//! Card #979: a granted lane takes the pushed catalog and agent rows from its
//! socket, with no HTTP; without the grant it reads as today.
use super::*;
use crate::tmux_daemon::push_wire::fixtures::*;

/// The upgrade, answered with `grant` in `x-tmux-ide-push` (none: an older
/// daemon).
#[allow(clippy::result_large_err)]
fn granted_upgrade(
    socket: TcpStream,
    grant: Option<&'static str>,
) -> tungstenite::WebSocket<TcpStream> {
    tungstenite::accept_hdr(
        socket,
        move |request: &tungstenite::handshake::server::Request,
              mut response: tungstenite::handshake::server::Response| {
            assert_eq!(
                request.uri().to_string(),
                "/ws/events?mode=semantic&push=catalog,agents"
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
fn text(frame: String) -> Message {
    Message::Text(frame.into())
}
/// A pushed catalog at `read_start`, with no favicon digests (nothing to
/// read for them).
fn pushed(read_start: u64) -> Message {
    text(frame(FLEET_CATALOG, |v| {
        v["readStart"] = json!(read_start);
        for row in v["catalog"]["sessions"][0]["sessions"]
            .as_array_mut()
            .unwrap()
        {
            row["faviconDigest"] = Value::Null;
        }
    }))
}
/// The daemon side: proofs, the upgrade with `grant`, hello and the
/// barrier; then `frames` once the client says go. Afterwards no other
/// connection was made: no HTTP read.
fn daemon(
    listener: TcpListener,
    identity: Value,
    grant: Option<&'static str>,
    go: mpsc::Receiver<Vec<Message>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut socket = proofs(&listener, &identity);
        response(&mut socket, &identity, false);
        let mut socket = granted_upgrade(socket, grant);
        socket.send(daemon_hello(&identity, 0)).unwrap();
        assert!(matches!(socket.read().unwrap(), Message::Text(_)));
        socket.send(ack(0)).unwrap();
        while let Ok(frames) = go.recv() {
            for frame in frames {
                socket.send(frame).unwrap();
            }
        }
        assert!(
            matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "the lane made an HTTP request"
        );
    })
}
/// Nothing from the lane for `period`: no change notice, no failure.
fn quiet(worker: &CatalogWatchWorker, period: Duration) {
    let start = Instant::now();
    while start.elapsed() < period {
        assert!(
            worker.poll().unwrap().is_none(),
            "the lane asked for a read"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_granted_lane_replaces_the_catalog_from_the_push_without_a_read() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected.clone(), || {}).unwrap();
    until(&worker).unwrap(); // the barrier's own read
    wait(|| worker.grant().catalog && worker.grant().agents);
    go.send(vec![catalog_change(1), pushed(1)]).unwrap();
    wait(|| worker.sequence() == 1);
    let mut taken = None;
    wait(|| {
        taken = worker.take_catalog();
        taken.is_some()
    });
    let (read_start, catalog) = taken.unwrap();
    assert_eq!(read_start, 1);
    assert_eq!(catalog.identity, expected);
    assert_eq!(catalog.service_version.as_deref(), Some("2.9.12"));
    assert_eq!(catalog.servers.len(), 2);
    assert_eq!(catalog.sessions[0].sessions.len(), 2);
    // Past the 2 s limit: the push covered the change, nothing is read.
    quiet(&worker, Duration::from_millis(2600));
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn an_older_push_waits_and_after_two_seconds_the_lane_reads() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    wait(|| worker.grant().catalog);
    go.send(vec![catalog_change(1), catalog_change(2), pushed(1)])
        .unwrap();
    wait(|| worker.sequence() == 2);
    let dirty = Instant::now();
    quiet(&worker, Duration::from_millis(1500));
    assert!(
        worker.take_catalog().is_none(),
        "a push older than the change"
    );
    until(&worker).unwrap();
    let waited = dirty.elapsed();
    assert!(
        waited >= Duration::from_millis(1500) && waited < Duration::from_secs(4),
        "{waited:?}"
    );
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn a_null_push_reads_at_once() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    wait(|| worker.grant().catalog);
    let null = frame(FLEET_CATALOG_NULL, |v| v["readStart"] = json!(1));
    go.send(vec![catalog_change(1), text(null)]).unwrap();
    let start = Instant::now();
    until(&worker).unwrap();
    assert!(start.elapsed() < Duration::from_secs(1));
    assert!(worker.take_catalog().is_none());
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn pushed_agent_rows_reach_the_owner_without_a_notice() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    wait(|| worker.grant().agents);
    go.send(vec![
        text(AGENTS_CHANGED.into()),
        text(AGENTS_CHANGED_NULL.into()),
    ])
    .unwrap();
    let mut agents = Vec::new();
    wait(|| {
        agents.extend(worker.take_agents());
        !agents.is_empty()
    });
    // The same session twice: only its latest rows wait.
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].read_start, 44);
    assert_eq!(agents[0].observation, None);
    quiet(&worker, Duration::from_millis(300));
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn an_older_daemon_grants_nothing_and_the_lane_reads_as_today() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = thread::spawn(move || {
        let mut socket = proofs(&listener, &identity);
        response(&mut socket, &identity, false);
        let mut socket = granted_upgrade(socket, None);
        socket.send(daemon_hello(&identity, 0)).unwrap();
        assert!(matches!(socket.read().unwrap(), Message::Text(_)));
        socket.send(ack(0)).unwrap();
        let frames: Vec<Message> = frames.recv().unwrap();
        for frame in frames {
            socket.send(frame).unwrap();
        }
        let _ = socket.read();
    });
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    assert_eq!(worker.grant(), crate::tmux_daemon::PushGrant::default());
    go.send(vec![catalog_change(1), pushed(1)]).unwrap();
    // The change asks for a read at once, as today.
    until(&worker).unwrap();
    // A pushed frame nobody granted is an unknown frame: the lane ends.
    assert!(matches!(
        until(&worker),
        Err(CatalogWatchError::Protocol(_))
    ));
    assert!(worker.take_catalog().is_none());
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn a_push_nothing_waits_for_is_dropped_and_steady_changes_still_read_in_two_seconds() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    wait(|| worker.grant().catalog);
    // No change is waiting: the push may be older than the caller's read.
    go.send(vec![pushed(0), catalog_change(1)]).unwrap();
    wait(|| worker.sequence() == 1);
    let dirty = Instant::now();
    assert!(worker.take_catalog().is_none(), "a push nothing waited for");
    quiet(&worker, Duration::from_millis(1200));
    // A later change does not restart the 2 s limit.
    go.send(vec![catalog_change(2)]).unwrap();
    wait(|| worker.sequence() == 2);
    until(&worker).unwrap();
    let waited = dirty.elapsed();
    assert!(waited < Duration::from_millis(2700), "{waited:?}");
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}

#[test]
fn a_gap_reads_at_once_and_leaves_nothing_dirty() {
    let (_sandbox, listener, source, identity, expected) = fixture();
    let (go, frames) = mpsc::sync_channel(4);
    let server = daemon(listener, identity, Some("catalog,agents"), frames);
    let worker = CatalogWatchWorker::spawn(source, expected, || {}).unwrap();
    until(&worker).unwrap();
    wait(|| worker.grant().catalog);
    go.send(vec![catalog_change(1), catalog_change(3)]).unwrap();
    let start = Instant::now();
    until(&worker).unwrap();
    assert!(start.elapsed() < Duration::from_secs(1));
    // The read covers the change: no second read at the 2 s limit.
    quiet(&worker, Duration::from_millis(2600));
    drop(go);
    worker.shutdown().unwrap();
    server.join().unwrap();
}
