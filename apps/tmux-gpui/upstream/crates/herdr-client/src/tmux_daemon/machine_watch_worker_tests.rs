//! Card #979: the registry watch takes pushed registries from its own events
//! socket, and long-polls only a daemon that grants no `machines` push.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_daemon::push_wire::fixtures::MACHINES_REGISTRY;
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    time::Instant,
};
use tungstenite::Message;

fn fixture() -> (super::super::tests::Sandbox, TcpListener, PathBuf, Value) {
    let sandbox = super::super::tests::Sandbox::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = sandbox.0.join("daemon.json");
    let record = json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,
        "productVersion":"2.9.12","instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt":"2026-10-25T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-private"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let identity = json!({"pid":123,"ok":true,"protocolVersion":4,"productVersion":"2.9.12",
        "instanceId":record["instanceId"],"startedAt":record["startedAt"]});
    (sandbox, listener, path, identity)
}
/// The next connection and its request head.
fn request(listener: &TcpListener) -> (TcpStream, String) {
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut socket = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                assert!(Instant::now() < deadline, "no request came");
                thread::sleep(Duration::from_millis(2));
            }
            Err(error) => panic!("{error}"),
        }
    };
    socket.set_nonblocking(false).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).unwrap();
        bytes.push(byte[0]);
        assert!(bytes.len() < 8192);
    }
    (socket, String::from_utf8(bytes).unwrap())
}
fn respond(socket: &mut TcpStream, body: &str, close: bool) {
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n{body}",
        body.len(),
        if close { "close" } else { "keep-alive" }
    )
    .unwrap();
}
fn identity_request(listener: &TcpListener, identity: &Value, close: bool) -> TcpStream {
    let (mut socket, head) = request(listener);
    assert!(head.starts_with("GET /identity "), "{head}");
    respond(&mut socket, &identity.to_string(), close);
    socket
}
/// Discovery's and the endpoint's proofs, then the events socket: its own
/// proof and the upgrade, answered with `grant`.
#[allow(clippy::result_large_err)]
fn events(
    listener: &TcpListener,
    identity: &Value,
    grant: Option<&'static str>,
) -> tungstenite::WebSocket<TcpStream> {
    for _ in 0..2 {
        drop(identity_request(listener, identity, true));
    }
    let socket = identity_request(listener, identity, false);
    tungstenite::accept_hdr(
        socket,
        move |request: &tungstenite::handshake::server::Request,
              mut response: tungstenite::handshake::server::Response| {
            assert_eq!(
                request.uri().to_string(),
                "/ws/events?mode=semantic&push=machines"
            );
            if let Some(grant) = grant {
                response
                    .headers_mut()
                    .insert("x-tmux-ide-push", grant.parse().unwrap());
            }
            Ok(response)
        },
    )
    .unwrap()
}
fn hello(identity: &Value) -> Message {
    let mut daemon = identity.clone();
    daemon.as_object_mut().unwrap().remove("pid");
    daemon.as_object_mut().unwrap().remove("ok");
    Message::Text(
        json!({"type":"hello","daemon":daemon,"sessions":[],"eventSequence":0})
            .to_string()
            .into(),
    )
}
fn until(worker: &MachineWatchWorker) -> MachineWatchNotice {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(notice) = worker.poll().unwrap() {
            return notice;
        }
        assert!(Instant::now() < deadline, "no notice");
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn a_granted_socket_hands_over_the_pushed_registry_and_never_long_polls() {
    let (_sandbox, listener, path, identity) = fixture();
    let (polled, first) = mpsc::sync_channel(1);
    let (done, finished) = mpsc::sync_channel(1);
    let server = thread::spawn(move || {
        let mut socket = events(&listener, &identity, Some("machines"));
        socket.send(hello(&identity)).unwrap();
        socket
            .send(Message::Text(MACHINES_REGISTRY.into()))
            .unwrap();
        // The same revision again, after the first was taken, changes nothing.
        first.recv().unwrap();
        socket
            .send(Message::Text(MACHINES_REGISTRY.into()))
            .unwrap();
        finished.recv().unwrap();
        assert!(
            matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "the watch made an HTTP request"
        );
    });
    let worker = MachineWatchWorker::spawn(path, || {}).unwrap();
    let registry = until(&worker).unwrap().unwrap();
    assert_eq!(registry.machines.len(), 1);
    assert_eq!(registry.machines[0].label, "Studio");
    polled.send(()).unwrap();
    thread::sleep(Duration::from_millis(300));
    assert!(worker.poll().unwrap().is_none(), "one notice per revision");
    done.send(()).unwrap();
    server.join().unwrap();
    worker.shutdown().unwrap();
}

#[test]
fn an_older_daemon_grants_nothing_and_the_watch_long_polls_as_today() {
    let (_sandbox, listener, path, identity) = fixture();
    let (done, finished) = mpsc::sync_channel::<()>(1);
    let (checked, second) = mpsc::sync_channel::<()>(1);
    let server = thread::spawn(move || {
        let socket = events(&listener, &identity, None);
        drop(socket);
        drop(identity_request(&listener, &identity, true));
        let (mut socket, head) = request(&listener);
        assert!(
            head.starts_with("GET /api/resources/saved-machines/watch?"),
            "{head}"
        );
        let mut daemon = identity.clone();
        daemon.as_object_mut().unwrap().remove("pid");
        daemon.as_object_mut().unwrap().remove("ok");
        let body = json!({"daemon":daemon,"revision":"a".repeat(64),
            "registry":{"version":1,"machines":[]}});
        respond(&mut socket, &body.to_string(), true);
        // The next round long-polls again: it does not reopen the socket.
        drop(identity_request(&listener, &identity, true));
        let (_socket, head) = request(&listener);
        assert!(
            head.starts_with("GET /api/resources/saved-machines/watch?"),
            "{head}"
        );
        checked.send(()).unwrap();
        finished.recv().unwrap();
    });
    let worker = MachineWatchWorker::spawn(path, || {}).unwrap();
    // A long-poll change says only "read again".
    let notice = until(&worker);
    assert!(matches!(notice, Ok(None)), "{notice:?}");
    assert!(
        second.recv_timeout(Duration::from_secs(5)).is_ok(),
        "the next round did not long-poll"
    );
    worker.cancel();
    done.send(()).unwrap();
    server.join().unwrap();
    worker.shutdown().unwrap();
}

#[test]
fn a_push_from_another_daemon_or_with_a_bad_revision_is_refused() {
    let another = |identity: &Value| {
        let mut identity = identity.clone();
        identity["instanceId"] = json!("0f0e6c51-36a4-4d8f-8d9b-0c1e2f3a4b5c");
        hello(&identity)
    };
    let bad_revision = || {
        Message::Text(
            crate::tmux_daemon::push_wire::fixtures::frame(MACHINES_REGISTRY, |frame| {
                frame["revision"] = json!("not-a-revision");
            })
            .into(),
        )
    };
    for case in ["another daemon", "bad revision"] {
        let (_sandbox, listener, path, identity) = fixture();
        let (done, finished) = mpsc::sync_channel::<()>(1);
        let server = thread::spawn(move || {
            let mut socket = events(&listener, &identity, Some("machines"));
            if case == "another daemon" {
                socket.send(another(&identity)).unwrap();
                socket
                    .send(Message::Text(MACHINES_REGISTRY.into()))
                    .unwrap();
            } else {
                socket.send(hello(&identity)).unwrap();
                socket.send(bad_revision()).unwrap();
            }
            finished.recv().unwrap();
        });
        let worker = MachineWatchWorker::spawn(path, || {}).unwrap();
        let notice = until(&worker);
        assert!(notice.is_err(), "{case}: {notice:?}");
        worker.cancel();
        done.send(()).unwrap();
        server.join().unwrap();
        worker.shutdown().unwrap();
    }
}

#[test]
fn a_daemon_found_again_is_asked_for_the_push_again() {
    let (_sandbox, listener, path, identity) = fixture();
    let (done, finished) = mpsc::sync_channel::<()>(1);
    let server = thread::spawn(move || {
        // An older daemon: no grant, and its long-poll fails.
        drop(events(&listener, &identity, None));
        drop(identity_request(&listener, &identity, true));
        let (socket, head) = request(&listener);
        assert!(
            head.starts_with("GET /api/resources/saved-machines/watch?"),
            "{head}"
        );
        drop(socket);
        // The daemon found again grants the push.
        let mut socket = events(&listener, &identity, Some("machines"));
        socket.send(hello(&identity)).unwrap();
        socket
            .send(Message::Text(MACHINES_REGISTRY.into()))
            .unwrap();
        finished.recv().unwrap();
    });
    let worker = MachineWatchWorker::spawn(path, || {}).unwrap();
    let failed = until(&worker);
    assert!(failed.is_err(), "{failed:?}");
    let registry = until(&worker);
    assert!(matches!(registry, Ok(Some(_))), "{registry:?}");
    worker.cancel();
    done.send(()).unwrap();
    server.join().unwrap();
    worker.shutdown().unwrap();
}
