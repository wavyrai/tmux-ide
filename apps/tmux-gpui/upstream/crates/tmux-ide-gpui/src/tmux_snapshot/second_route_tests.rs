//! Uploads and port forwarding over a way that isn't SSH (#1055), from a drop
//! on the window to a daemon that proves itself and back. Such a machine has no
//! SSH destination; what took that for "this Mac" pasted this Mac's own path
//! into the other machine's shell.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::{
    SnapshotView,
    browser::NativeOwner,
    chat::tests::{Open, draw, inputs, open},
    pane_upload::PaneUploads,
    port_forwards::PortForwards,
};
use core::prelude::v1::test;
use gpui::{Entity, TestAppContext, VisualTestContext};
use herdr_client::tmux_daemon::{CatalogSource, Grant, Route};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{Cursor, Read, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

/// Every request line but the identity proofs.
type Seen = Arc<Mutex<Vec<String>>>;

/// How the machine's daemon answers an upload.
#[derive(Clone, Copy, PartialEq)]
enum Uploads {
    Stored,
    Refused,
    NotOffered,
}

/// Another machine: its daemon on a port of this Mac, and the way to it. The
/// daemon's thread ends with the test program.
fn machine(uploads: Uploads) -> (Route, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let identity = json!({"pid":123,"protocolVersion":4,"productVersion":"2.9.35",
        "instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc","startedAt":"2026-12-07T02:00:00Z"});
    let mut daemon = identity.clone();
    daemon["port"] = 4111.into();
    daemon["bindHostname"] = "127.0.0.1".into();
    daemon["authToken"] = "fixture".into();
    let descriptor = json!({"version":1,"daemon":daemon}).to_string();
    let mut identity = identity;
    identity["ok"] = true.into();
    let seen = Seen::default();
    let log = seen.clone();
    thread::spawn(move || {
        for socket in listener.incoming() {
            let (identity, log) = (identity.clone(), log.clone());
            thread::spawn(move || serve(socket.unwrap(), &identity, &log, uploads));
        }
    });
    let name = uuid::Uuid::new_v4().simple().to_string();
    (Route::stand_in(&name, port, &descriptor), seen)
}

fn serve(mut socket: TcpStream, identity: &Value, log: &Seen, uploads: Uploads) {
    let limit = Some(Duration::from_secs(10));
    socket.set_read_timeout(limit).unwrap();
    loop {
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            if socket.read_exact(&mut byte).is_err() {
                return;
            }
            head.push(byte[0]);
        }
        let text = String::from_utf8(head.clone())
            .unwrap()
            .to_ascii_lowercase();
        let line = text.lines().next().unwrap().to_owned();
        if line.starts_with("get /identity ") {
            answer(&mut socket, 200, identity);
            continue;
        }
        assert!(
            text.contains("\r\nauthorization: bearer fixture\r\n"),
            "{line}"
        );
        log.lock().unwrap().push(line.clone());
        if line.starts_with("get /api/v2/port?") {
            return echo(head, socket);
        }
        let length = (text.lines())
            .find_map(|line| line.strip_prefix("content-length: "))
            .map_or(0, |length| length.parse().unwrap());
        let mut body = vec![0; length];
        socket.read_exact(&mut body).unwrap();
        if line.starts_with("post /api/v2/capabilities") {
            let mut offers = json!({"portForward":{"version":1,"path":"/api/v2/port"}});
            if uploads != Uploads::NotOffered {
                offers["uploads"] =
                    json!({"version":1,"path":"/api/v2/uploads","maxBytes":1 << 20});
            }
            answer(
                &mut socket,
                200,
                &json!({"status":"ok","capabilities":offers}),
            );
        } else if line.starts_with("post /api/v2/uploads ") && uploads == Uploads::Stored {
            let path = there(&body);
            let id = path.rsplit('/').next().unwrap().trim_end_matches(".txt");
            answer(
                &mut socket,
                200,
                &json!({"status":"ok","upload":{"id":id,"path":path,
                "bytes":body.len(),"type":"application/octet-stream"}}),
            );
        } else {
            answer(&mut socket, 500, &json!({}));
        }
    }
}
/// Where the other machine keeps an upload of `bytes`.
fn there(bytes: &[u8]) -> String {
    let id: String = (Sha256::digest(bytes).iter())
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("/home/dev/.local/state/tmux-ide/uploads/{id}.txt")
}
fn answer(socket: &mut TcpStream, status: u16, body: &Value) {
    let body = body.to_string();
    let _ = write!(
        socket,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
}

struct Replay(Cursor<Vec<u8>>, TcpStream);
impl Read for Replay {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.0.read(buf)? {
            0 => self.1.read(buf),
            read => Ok(read),
        }
    }
}
impl Write for Replay {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.1.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.1.flush()
    }
}
/// The machine's dev server: sends every frame back.
#[allow(clippy::result_large_err)]
fn echo(head: Vec<u8>, socket: TcpStream) {
    use tungstenite::handshake::server::{Request, Response};
    let accept = |_: &Request, mut response: Response| {
        let protocol = "tmux-ide-port-v1".parse().unwrap();
        (response.headers_mut()).insert("Sec-WebSocket-Protocol", protocol);
        Ok(response)
    };
    let mut ws = tungstenite::accept_hdr(Replay(Cursor::new(head), socket), accept).unwrap();
    while let Ok(message) = ws.read() {
        if message.is_binary() && ws.send(message).is_err() {
            return;
        }
    }
}

/// A window that shows `source`.
fn window(cx: &mut TestAppContext, source: CatalogSource) -> Open<'_> {
    let open = open(cx, false);
    open.cx.update(|_, cx| {
        open.view.update(cx, |view, cx| {
            let owner = NativeOwner::new(source);
            view.pane_uploads = PaneUploads::new(Some(owner.clone()));
            view.port_forwards = PortForwards::new(Some(owner));
            view.browser_state.remote_copy.machine = "devbox".into();
            cx.notify();
        })
    });
    open
}
/// Drops a file of this Mac on the pane; what the pane's program then got, and
/// what the window says.
fn drop_on(
    cx: &mut TestAppContext,
    source: CatalogSource,
) -> (Vec<String>, Option<String>, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.txt");
    std::fs::write(&file, b"hello").unwrap();
    let Open {
        view, receiver, cx, ..
    } = window(cx, source);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.drop_files(std::slice::from_ref(&file), None, cx);
        })
    });
    cx.run_until_parked();
    draw(cx);
    let said = cx.update(|_, cx| {
        let now = cx.background_executor().now();
        view.read(cx).pane_uploads.notice(now).map(str::to_owned)
    });
    (inputs(&receiver), said, file)
}
fn offered(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> bool {
    cx.update(|_, cx| view.read(cx).port_forwards.available())
}

#[gpui::test]
fn a_dropped_file_goes_to_the_machine_and_the_machines_path_is_pasted(cx: &mut TestAppContext) {
    let (way, seen) = machine(Uploads::Stored);
    let source = CatalogSource::granted(way, None, Grant::Full);
    let (pasted, said, _) = drop_on(cx, source);
    assert_eq!(pasted, [format!("pane-a:Paste(\"{} \")", there(b"hello"))]);
    assert_eq!(said, None);
    let uploads = (seen.lock().unwrap().iter())
        .filter(|line| line.starts_with("post /api/v2/uploads "))
        .count();
    assert_eq!(uploads, 1);
}

/// The most important one: whatever goes wrong, this Mac's path stays here.
#[gpui::test]
fn this_macs_path_is_never_pasted_into_another_machine(cx: &mut TestAppContext) {
    let mut sources = Vec::new();
    for uploads in [Uploads::Stored, Uploads::Refused, Uploads::NotOffered] {
        for grant in [Grant::Full, Grant::ReadOnly, Grant::Unknown] {
            sources.push(CatalogSource::granted(machine(uploads).0, None, grant));
        }
    }
    // Nobody answers there, and a daemon that isn't one.
    for descriptor in ["{}", "not a daemon"] {
        let gone = Route::stand_in("gone", 1, descriptor);
        sources.push(CatalogSource::granted(gone, None, Grant::Full));
    }
    let count = sources.len();
    let mut arrived = 0;
    for source in sources {
        let (pasted, said, file) = drop_on(cx, source);
        let dir = file.parent().unwrap().to_str().unwrap().to_owned();
        assert!(!pasted.concat().contains(&dir), "{pasted:?}");
        match pasted.len() {
            0 => assert!(said.unwrap().starts_with(['C', 'U']), "nothing said why"),
            _ => arrived += 1,
        }
    }
    assert_eq!(
        (count, arrived),
        (11, 1),
        "only a full grant that stores it"
    );
}

#[gpui::test]
fn a_file_dropped_on_this_mac_still_pastes_its_own_path(cx: &mut TestAppContext) {
    let nowhere = CatalogSource::Local(PathBuf::from("/nowhere/daemon.json"));
    let (pasted, said, file) = drop_on(cx, nowhere);
    assert_eq!(pasted, [format!("pane-a:Paste(\"{} \")", file.display())]);
    assert_eq!(said, None);
}

#[gpui::test]
fn a_port_of_the_machine_is_offered_and_carries_bytes(cx: &mut TestAppContext) {
    let (way, seen) = machine(Uploads::Stored);
    let Open { view, cx, .. } = window(cx, CatalogSource::granted(way, None, Grant::Full));
    assert!(offered(&view, cx));
    cx.update(|_, cx| view.update(cx, |view, cx| view.start_port_forward(3000, cx)));
    cx.run_until_parked();
    let address = cx.update(|_, cx| {
        let list = view.read(cx).port_forwards.list();
        assert_eq!(list.len(), 1, "no forward was opened");
        assert_eq!(list[0].0, 3000);
        view.read(cx).port_forwards.local_ports()[0]
    });
    let mut browser = TcpStream::connect(("127.0.0.1", address)).unwrap();
    let limit = Some(Duration::from_secs(10));
    browser.set_read_timeout(limit).unwrap();
    browser.write_all(b"GET / there").unwrap();
    let mut back = [0; 11];
    browser.read_exact(&mut back).unwrap();
    assert_eq!(&back, b"GET / there");
    let seen = seen.lock().unwrap().join("\n");
    assert!(seen.contains("get /api/v2/port?"), "{seen}");
    cx.update(|_, cx| view.update(cx, |view, _| assert!(view.port_forwards.stop(3000))));
}

#[gpui::test]
fn a_machine_that_grants_no_change_is_offered_neither(cx: &mut TestAppContext) {
    for grant in [Grant::ReadOnly, Grant::Unknown] {
        let (way, seen) = machine(Uploads::Stored);
        let source = CatalogSource::granted(way, None, grant);
        let Open { view, cx, .. } = window(cx, source.clone());
        assert!(!offered(&view, cx), "{grant:?}");
        cx.update(|_, cx| view.update(cx, |view, cx| view.start_port_forward(3000, cx)));
        cx.run_until_parked();
        cx.update(|_, cx| {
            let forwards = &view.read(cx).port_forwards;
            assert!(forwards.list().is_empty() && forwards.opening().is_none());
        });
        let (pasted, said, _) = drop_on(cx, source);
        assert_eq!(pasted, Vec::<String>::new());
        assert_eq!(
            said.as_deref(),
            Some("Couldn't paste: this Mac may look at that machine, not change it")
        );
        assert!(seen.lock().unwrap().is_empty(), "the machine was asked");
    }
}

#[gpui::test]
fn this_mac_needs_no_forward(cx: &mut TestAppContext) {
    let nowhere = CatalogSource::Local(PathBuf::from("/nowhere/daemon.json"));
    let Open { view, cx, .. } = window(cx, nowhere);
    assert!(!offered(&view, cx));
}
