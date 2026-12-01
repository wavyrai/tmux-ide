#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_ssh::{RemoteDescriptor, RemoteTransport};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Mutex, mpsc},
    thread,
    time::Duration,
};
fn identity() -> serde_json::Value {
    serde_json::json!({"ok":true,"pid":123,"protocolVersion":4,"productVersion":"2.9.12","instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc","startedAt":"2026-10-25T02:00:00Z"})
}
fn descriptor() -> RemoteDescriptor {
    let mut value = identity();
    value.as_object_mut().unwrap().remove("ok");
    value["port"] = 4111.into();
    value["bindHostname"] = "127.0.0.1".into();
    value["authToken"] = "fixture".into();
    RemoteDescriptor::parse(
        &serde_json::to_vec(&serde_json::json!({"version":1,"daemon":value})).unwrap(),
        None,
    )
    .unwrap()
}
fn request(stream: &mut TcpStream) {
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        bytes.push(byte[0]);
        assert!(bytes.len() < 8192);
    }
}
fn reply(stream: &mut TcpStream, body: serde_json::Value) {
    let body = serde_json::to_vec(&body).unwrap();
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .unwrap();
    stream.write_all(&body).unwrap();
}
fn fixture() -> RemoteTransport {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        request(&mut stream);
        reply(&mut stream, identity());
    });
    let route = RemoteTransport::fixture(port, descriptor()).unwrap();
    server.join().unwrap();
    route
}
/// A route whose daemon stays up: every connection is answered, the identity
/// read with the fixture's identity and anything else with `{}`.
fn serving_fixture() -> RemoteTransport {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            thread::spawn(move || {
                loop {
                    let mut bytes = Vec::new();
                    while !bytes.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        if stream.read_exact(&mut byte).is_err() {
                            return;
                        }
                        bytes.push(byte[0]);
                    }
                    let line = String::from_utf8_lossy(&bytes);
                    let line = line.lines().next().unwrap_or_default();
                    if line.contains("/identity") {
                        reply(&mut stream, identity());
                    } else {
                        reply(&mut stream, serde_json::json!({}));
                    }
                }
            });
        }
    });
    RemoteTransport::fixture(port, descriptor()).unwrap()
}
fn route(owner: &Owner) -> &Arc<RemoteTransport> {
    match owner {
        Owner::Remote(route) => route,
        _ => panic!("not remote"),
    }
}
fn shutdown(owner: Owner) {
    let Owner::Remote(route) = owner else {
        panic!("not remote")
    };
    let Ok(route) = Arc::try_unwrap(route) else {
        panic!("route retained")
    };
    route.shutdown_fixture().unwrap();
}
#[test]
fn stale_worker_reset_cannot_retire_replacement_generation() {
    let source = CatalogSource::Remote(Arc::new(RemoteSource {
        target: crate::tmux_ssh::SshTarget::parse("fixture.invalid").unwrap(),
        expected_environment: None,
        route: Arc::new(Mutex::new(Some(fixture()))),
        opening: Mutex::new(None),
        stopped: AtomicBool::new(false),
    }));
    let first = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let second = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(route(&first).generation(), route(&second).generation());
    source.reset(Some(&first)).unwrap();
    assert!(route(&second).capability_route().is_err());
    let CatalogSource::Remote(shared) = &source else {
        panic!("not remote")
    };
    *shared.route.lock().unwrap() = Some(fixture());
    source.reset(Some(&second)).unwrap();
    let replacement = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    assert_ne!(route(&first).generation(), route(&replacement).generation());
    assert!(route(&replacement).capability_route().is_ok());
    drop(second);
    shutdown(first);
    drop(source);
    shutdown(replacement);
}
#[test]
fn slow_lane_does_not_block_foreground_on_shared_tunnel() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (blocked_tx, blocked_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut slow, _) = listener.accept().unwrap();
        request(&mut slow);
        reply(&mut slow, identity());
        let slow = thread::spawn(move || {
            request(&mut slow);
            blocked_tx.send(()).unwrap();
            release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            reply(&mut slow, serde_json::json!({}));
        });
        let (mut fast, _) = listener.accept().unwrap();
        request(&mut fast);
        reply(&mut fast, identity());
        request(&mut fast);
        reply(&mut fast, serde_json::json!({}));
        slow.join().unwrap();
    });
    let root = RemoteTransport::fixture(port, descriptor()).unwrap();
    let slow = root.fork().unwrap();
    let fast = root.fork().unwrap();
    assert_eq!(slow.generation(), fast.generation());
    let worker = thread::spawn(move || {
        slow.capabilities(&Arc::new(AtomicBool::new(false)))
            .unwrap();
        slow
    });
    blocked_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(
        fast.capabilities(&Arc::new(AtomicBool::new(false)))
            .unwrap(),
        b"{}"
    );
    release_tx.send(()).unwrap();
    let slow = worker.join().unwrap();
    server.join().unwrap();
    drop(root);
    drop(slow);
    fast.shutdown_fixture().unwrap();
}

#[test]
fn shutdown_retires_all_lanes_and_prevents_rediscovery() {
    let source = CatalogSource::Remote(Arc::new(RemoteSource {
        target: crate::tmux_ssh::SshTarget::parse("fixture.invalid").unwrap(),
        expected_environment: None,
        route: Arc::new(Mutex::new(Some(fixture()))),
        opening: Mutex::new(None),
        stopped: AtomicBool::new(false),
    }));
    let cancelled = Arc::new(AtomicBool::new(false));
    let first = source.discover(&cancelled).unwrap();
    let second = source.discover(&cancelled).unwrap();
    source.shutdown().unwrap();
    assert!(route(&first).capability_route().is_err());
    assert!(route(&second).capability_route().is_err());
    assert!(matches!(source.discover(&cancelled), Err(Error::Retired)));
    source.shutdown().unwrap();
    drop(second);
    shutdown(first);
}
#[test]
fn shutdown_cancels_pending_discovery_without_starting_a_connection() {
    let source = CatalogSource::remote(
        crate::tmux_ssh::SshTarget::parse("fixture.invalid").unwrap(),
        None,
    );
    let cancelled = Arc::new(AtomicBool::new(false));
    let CatalogSource::Remote(shared) = &source else {
        panic!("not remote")
    };
    *shared.opening.lock().unwrap() = Some(cancelled.clone());
    source.shutdown().unwrap();
    assert!(cancelled.load(Ordering::Acquire));
    assert!(matches!(
        source.discover(&Arc::new(AtomicBool::new(false))),
        Err(Error::Retired)
    ));
}

/// 16 Nov: the app opened one SSH forward per source of the same machine
/// (window, picker, fleet row). Sources of one machine now share its route;
/// another machine, or the same host for another environment, does not.
#[test]
fn sources_of_one_machine_share_one_route() {
    let target = |host: &str| crate::tmux_ssh::SshTarget::parse(host).unwrap();
    let route = |source: &CatalogSource| match source {
        CatalogSource::Remote(source) => source.route.clone(),
        CatalogSource::Local(_) => panic!("not remote"),
    };
    let a = CatalogSource::remote(target("share-a.invalid"), None);
    let b = CatalogSource::remote(target("share-a.invalid"), None);
    let other = CatalogSource::remote(target("share-b.invalid"), None);
    let env = CatalogSource::remote(target("share-a.invalid"), Some("env-2".into()));
    assert!(Arc::ptr_eq(&route(&a), &route(&b)));
    assert!(!Arc::ptr_eq(&route(&a), &route(&other)));
    assert!(!Arc::ptr_eq(&route(&a), &route(&env)));
    // A healthy route one source opened serves the other: no second forward.
    *route(&a).lock().unwrap() = Some(fixture());
    let opened = b.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(
        Some(self::route(&opened).generation()),
        route(&a)
            .lock()
            .unwrap()
            .as_ref()
            .map(RemoteTransport::generation)
    );
    // Shutting one source down leaves the route to the other.
    a.shutdown().unwrap();
    drop(a);
    assert!(
        route(&b).lock().unwrap().is_some(),
        "the other source lost its route"
    );
    drop(opened);
    // The last source's shutdown ends it.
    b.shutdown().unwrap();
    assert!(route(&b).lock().unwrap().is_none());
    // A new source after the last one starts afresh.
    drop(b);
    let again = CatalogSource::remote(target("share-a.invalid"), None);
    assert!(route(&again).lock().unwrap().is_none());
}

/// Review of 18c558c5 (blocking): one window's reset (Home, refresh,
/// restart_discovery) must not end the forward another window of the same
/// machine is using. The reviewer's probe.
#[test]
fn one_sources_reset_keeps_the_others_route() {
    let target = crate::tmux_ssh::SshTarget::parse("share-probe.invalid").unwrap();
    let slot = |source: &CatalogSource| match source {
        CatalogSource::Remote(source) => source.route.clone(),
        CatalogSource::Local(_) => panic!("not remote"),
    };
    let a = CatalogSource::remote(target.clone(), None);
    let b = CatalogSource::remote(target, None);
    *slot(&a).lock().unwrap() = Some(serving_fixture());
    let owner_a = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let owner_b = b.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    // Window A goes back to Home: its worker resets with its own owner.
    a.reset(Some(&owner_a)).unwrap();
    let alive = slot(&b)
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|route| route.probe() == crate::tmux_ssh::Probe::Answered);
    assert!(alive, "window A's reset ended window B's forward");
    assert!(route(&owner_b).capability_route().is_ok());
    drop((owner_a, owner_b));
    b.shutdown().unwrap();
    a.shutdown().unwrap();
}

/// A shared route that failed is replaced for every source, not reused.
#[test]
fn a_failed_shared_route_is_cleared_for_every_source() {
    let target = crate::tmux_ssh::SshTarget::parse("share-broken.invalid").unwrap();
    let slot = |source: &CatalogSource| match source {
        CatalogSource::Remote(source) => source.route.clone(),
        CatalogSource::Local(_) => panic!("not remote"),
    };
    let a = CatalogSource::remote(target.clone(), None);
    let b = CatalogSource::remote(target, None);
    *slot(&a).lock().unwrap() = Some(fixture());
    let owner_a = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    // The forward fails.
    slot(&a).lock().unwrap().as_ref().unwrap().retire();
    a.reset(Some(&owner_a)).unwrap();
    assert!(slot(&a).lock().unwrap().is_none());
    assert!(
        slot(&b).lock().unwrap().is_none(),
        "a failed route was kept for B"
    );
    drop(owner_a);
}

/// Review of 01c1de50 (blocking): the remote daemon behind a shared forward
/// went away (a restart or an update: new instance and token). ssh still
/// runs, so the forward looks alive, but no request gets through. A source
/// that resets must get a new route, also while another source holds the old
/// one. The reviewer's probe.
#[test]
fn a_route_to_a_gone_daemon_is_replaced_while_shared() {
    let target = crate::tmux_ssh::SshTarget::parse("share-stale.invalid").unwrap();
    let slot = |source: &CatalogSource| match source {
        CatalogSource::Remote(source) => source.route.clone(),
        CatalogSource::Local(_) => panic!("not remote"),
    };
    let a = CatalogSource::remote(target.clone(), None);
    let b = CatalogSource::remote(target, None);
    // fixture(): its daemon answered the identity read and is gone now.
    *slot(&a).lock().unwrap() = Some(fixture());
    let before = slot(&a).lock().unwrap().as_ref().unwrap().generation();
    let owner_a = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let owner_b = b.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    assert!(
        route(&owner_a)
            .capabilities(&AtomicBool::new(false))
            .is_err()
    );
    a.reset(Some(&owner_a)).unwrap();
    let kept = slot(&a)
        .lock()
        .unwrap()
        .as_ref()
        .map(RemoteTransport::generation);
    drop((owner_a, owner_b));
    b.shutdown().unwrap();
    a.shutdown().unwrap();
    assert!(
        kept.as_ref() != Some(&before),
        "the dead route is reused for A while B holds it"
    );
}

/// Review of dc0cbf7c: the proof a reset makes has one bound, 2.5 s, for the
/// identity read of a new connection and the request together. A daemon that
/// answers each slowly (1.5 s apiece, 3 s in all) is not proven, and the
/// proof gives up near the bound, not after both answers. Since #886 such a
/// route is silent (slow), not failed.
#[test]
fn the_proof_of_a_route_has_one_bound() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for (index, stream) in listener.incoming().enumerate() {
            let Ok(mut stream) = stream else { return };
            thread::spawn(move || {
                // The fixture's own connection answers at once.
                let delay = Duration::from_millis(if index == 0 { 0 } else { 1500 });
                loop {
                    let mut bytes = Vec::new();
                    while !bytes.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        if stream.read_exact(&mut byte).is_err() {
                            return;
                        }
                        bytes.push(byte[0]);
                    }
                    thread::sleep(delay);
                    let line = String::from_utf8_lossy(&bytes);
                    if line
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .contains("/identity")
                    {
                        reply(&mut stream, identity());
                    } else {
                        reply(&mut stream, serde_json::json!({}));
                    }
                }
            });
        }
    });
    let route = RemoteTransport::fixture(port, descriptor()).unwrap();
    // The fixture's proven connection is taken away: the proof needs a new one.
    let _lane = route.fork().unwrap();
    let started = std::time::Instant::now();
    let probe = route.probe();
    let took = started.elapsed();
    assert_eq!(
        probe,
        crate::tmux_ssh::Probe::Silent,
        "a proof past its bound counted"
    );
    assert!(
        took < crate::tmux_ssh::PROOF_LIMIT + Duration::from_millis(400),
        "the proof took {took:?}"
    );
}

/// The remote daemon is updated underneath an open route: it restarts on the
/// same port with a new version. The route no longer proves itself, a reset
/// replaces it, and the replacement's clients get the new version's gates.
#[test]
fn a_reconnect_to_an_updated_daemon_takes_its_new_version() {
    let versioned = |version: &str| {
        let mut value = identity();
        value["productVersion"] = version.into();
        value
    };
    let descriptor = |version: &str| {
        let mut value = versioned(version);
        value.as_object_mut().unwrap().remove("ok");
        value["port"] = 4111.into();
        value["bindHostname"] = "127.0.0.1".into();
        value["authToken"] = "fixture".into();
        RemoteDescriptor::parse(
            &serde_json::to_vec(&serde_json::json!({"version":1,"daemon":value})).unwrap(),
            None,
        )
        .unwrap()
    };
    let scope = crate::tmux_handoff::ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: "d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
    };
    let servers = serde_json::json!({"version":1,"servers":[{"state":"online","serverId":scope.server_id,"label":"Remote","generation":scope.generation}]});
    // One port, one daemon at a time: a connection made to the old daemon
    // closes once the new one runs, as a restarted process's would.
    let running = Arc::new(Mutex::new(String::from("2.9.25")));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let daemon = running.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let daemon = daemon.clone();
            let (servers, versioned) = (servers.clone(), versioned);
            thread::spawn(move || {
                let started = daemon.lock().unwrap().clone();
                loop {
                    let mut bytes = Vec::new();
                    while !bytes.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        if stream.read_exact(&mut byte).is_err() {
                            return;
                        }
                        bytes.push(byte[0]);
                    }
                    if *daemon.lock().unwrap() != started {
                        return;
                    }
                    let line = String::from_utf8_lossy(&bytes);
                    let line = line.lines().next().unwrap_or_default();
                    if line.contains("/identity") {
                        reply(&mut stream, versioned(&started));
                    } else if line.contains("/api/v1/tmux-servers ") {
                        reply(&mut stream, servers.clone());
                    } else {
                        reply(&mut stream, serde_json::json!({}));
                    }
                }
            });
        }
    });
    let source = CatalogSource::remote(
        crate::tmux_ssh::SshTarget::parse("updated-daemon.invalid").unwrap(),
        None,
    );
    let CatalogSource::Remote(shared) = &source else {
        panic!("not remote")
    };
    *shared.route.lock().unwrap() =
        Some(RemoteTransport::fixture(port, descriptor("2.9.25")).unwrap());
    let old = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let client = old.select_server(&scope).unwrap();
    assert_eq!(client.product_version().as_deref(), Some("2.9.25"));
    assert!(!client.window_streams());
    *running.lock().unwrap() = String::from("2.9.27");
    // The old route cannot reach the new daemon: its descriptor's version is
    // not what the new daemon's identity says.
    assert_eq!(
        shared.route.lock().unwrap().as_ref().unwrap().probe(),
        crate::tmux_ssh::Probe::Failed
    );
    source.reset(Some(&old)).unwrap();
    assert!(shared.route.lock().unwrap().is_none());
    // In place of SSH discovery, which reads the new daemon's record.
    *shared.route.lock().unwrap() =
        Some(RemoteTransport::fixture(port, descriptor("2.9.27")).unwrap());
    let new = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let updated = new.select_server(&scope).unwrap();
    assert_eq!(updated.product_version().as_deref(), Some("2.9.27"));
    assert!(updated.window_streams());
    drop((client, updated, old, new));
    source.shutdown().unwrap();
}

/// #853: the network went away and the shared route's forward exited, before
/// the window's worker held an owner of it. Every later discovery forked the
/// dead route and failed at once with "SSH tunnel exited", also after the
/// network was back and after a refresh. Discovery drops it now; a route whose
/// forward still runs is kept.
#[test]
fn a_shared_route_whose_forward_exited_is_dropped_by_the_next_discovery() {
    let dead = fixture();
    dead.retire();
    assert!(dead.fork().is_err(), "a retired forward still forks");
    let mut cached = Some(dead);
    drop_exited(&mut cached).unwrap();
    assert!(
        cached.is_none(),
        "the dead route is kept for the next discovery"
    );
    let live = fixture();
    let generation = live.generation();
    let mut cached = Some(live);
    drop_exited(&mut cached).unwrap();
    assert_eq!(
        cached.as_ref().map(RemoteTransport::generation),
        Some(generation)
    );
    cached.take().unwrap().shutdown_fixture().unwrap();
}

/// How a fixture daemon answers anything but its identity read.
#[derive(Clone, Copy)]
enum Answer {
    /// `{}`, after this long.
    After(Duration),
    /// An error status at once.
    Status(u16),
    /// The socket closes with no answer (ssh's forward to a gone daemon).
    Close,
    /// Half a status line, then close.
    Garbage,
    /// Bytes that are not HTTP, and the socket stays open.
    Junk,
    /// The first request answers after this long, every later one at once.
    SlowOnce(Duration),
}
/// A route whose daemon stays up and answers each identity read at once and
/// every other request as `answer` says. Its ssh (a fixture process) runs.
fn answering_fixture(answer: Answer) -> RemoteTransport {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let slowed = Arc::new(AtomicBool::new(false));
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let slowed = slowed.clone();
            thread::spawn(move || {
                loop {
                    let mut bytes = Vec::new();
                    while !bytes.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        if stream.read_exact(&mut byte).is_err() {
                            return;
                        }
                        bytes.push(byte[0]);
                    }
                    let line = String::from_utf8_lossy(&bytes);
                    let line = line.lines().next().unwrap_or_default().to_owned();
                    let (status, body) = if line.contains("/identity") {
                        (200, identity())
                    } else {
                        match answer {
                            Answer::After(delay) => {
                                thread::sleep(delay);
                                (200, serde_json::json!({}))
                            }
                            Answer::Status(code) => (code, serde_json::json!({"error":"busy"})),
                            Answer::Close => return,
                            Answer::Garbage => {
                                let _ = stream.write_all(b"HTTP/1.1 2");
                                return;
                            }
                            Answer::Junk => {
                                let _ = stream.write_all(b"NOT-HTTP AT ALL\r\n\r\n");
                                thread::sleep(Duration::from_secs(5));
                                return;
                            }
                            Answer::SlowOnce(delay) => {
                                if !slowed.swap(true, Ordering::AcqRel) {
                                    thread::sleep(delay);
                                }
                                (200, serde_json::json!({}))
                            }
                        }
                    };
                    let body = serde_json::to_vec(&body).unwrap();
                    let head = format!(
                        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n",
                        body.len()
                    );
                    // The client may have given up and closed: not an error here.
                    if stream.write_all(head.as_bytes()).is_err()
                        || stream.write_all(&body).is_err()
                    {
                        return;
                    }
                }
            });
        }
    });
    RemoteTransport::fixture(port, descriptor()).unwrap()
}
fn slot_of(source: &CatalogSource) -> SharedRoute {
    match source {
        CatalogSource::Remote(source) => source.route.clone(),
        CatalogSource::Local(_) => panic!("not remote"),
    }
}
fn generation_in(source: &CatalogSource) -> Option<uuid::Uuid> {
    slot_of(source)
        .lock()
        .unwrap()
        .as_ref()
        .map(RemoteTransport::generation)
}

/// Card #886: a reset (Home, a refresh) proved the route within 2.5 s and
/// shut its forward down when the proof ran out, also while ssh ran and the
/// daemon only answered late, and it always shut down the route of a source
/// that had it to itself. Each Home on a slow link then paid a new ssh
/// handshake and showed the machine reconnecting. A route that answers, or
/// one that is only slow, stays, for a source alone and for one that shares
/// it; the next discovery forks the same forward.
#[test]
fn a_reset_keeps_a_route_that_answers_or_is_only_slow() {
    let cases = [
        ("answers, alone", Duration::ZERO, false),
        ("answers, shared", Duration::ZERO, true),
        ("slow, alone", Duration::from_secs(4), false),
        ("slow, shared", Duration::from_secs(4), true),
    ];
    let mut replaced = Vec::new();
    for (index, (label, delay, shared)) in cases.into_iter().enumerate() {
        let target = crate::tmux_ssh::SshTarget::parse(&format!("keep-{index}.invalid")).unwrap();
        let a = CatalogSource::remote(target.clone(), None);
        let other = shared.then(|| CatalogSource::remote(target, None));
        *slot_of(&a).lock().unwrap() = Some(answering_fixture(Answer::After(delay)));
        let before = generation_in(&a).unwrap();
        let owner = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
        a.reset(Some(&owner)).unwrap();
        if generation_in(&a) != Some(before) {
            replaced.push(label);
            drop(owner);
        } else {
            let again = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
            assert_eq!(route(&again).generation(), before, "{label}");
            drop((owner, again));
        }
        if let Some(other) = other {
            other.shutdown().unwrap();
        }
        a.shutdown().unwrap();
    }
    assert!(
        replaced.is_empty(),
        "the reset shut down a live forward: {replaced:?}"
    );
}

/// A daemon that answers the reset's probe with an error is not slow: the
/// route is replaced, as a gone daemon's is.
#[test]
fn a_reset_replaces_a_route_whose_daemon_answers_with_an_error() {
    let target = crate::tmux_ssh::SshTarget::parse("error-answer.invalid").unwrap();
    let a = CatalogSource::remote(target.clone(), None);
    let b = CatalogSource::remote(target, None);
    *slot_of(&a).lock().unwrap() = Some(answering_fixture(Answer::Status(503)));
    let owner = a.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(
        slot_of(&a).lock().unwrap().as_ref().unwrap().probe(),
        crate::tmux_ssh::Probe::Failed
    );
    a.reset(Some(&owner)).unwrap();
    assert_eq!(generation_in(&a), None, "a route answering 503 was kept");
    drop(owner);
    b.shutdown().unwrap();
    a.shutdown().unwrap();
}

/// The probe tells slow from dead: silence within the bound while ssh runs
/// is slow; a refused connection (the listener is gone) or an exited ssh is
/// failed at once, without waiting out the bound.
#[test]
fn a_probe_tells_a_slow_route_from_a_dead_one() {
    let slow = answering_fixture(Answer::After(Duration::from_secs(4)));
    let started = std::time::Instant::now();
    assert_eq!(slow.probe(), crate::tmux_ssh::Probe::Silent);
    assert!(started.elapsed() < crate::tmux_ssh::PROOF_LIMIT + Duration::from_millis(400));
    slow.shutdown_fixture().unwrap();
    // fixture(): its listener closed after the identity read.
    let gone = fixture();
    let _lane = gone.fork().unwrap();
    let started = std::time::Instant::now();
    assert_eq!(gone.probe(), crate::tmux_ssh::Probe::Failed);
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "a refusal waited"
    );
    let exited = answering_fixture(Answer::After(Duration::ZERO));
    exited.retire();
    assert_eq!(exited.probe(), crate::tmux_ssh::Probe::Failed);
}

/// Review of 9d18baf4b, item 2: an answer that is not one (the socket closes,
/// half a status line, bytes that are not HTTP) is failed, not slow, so the
/// route is replaced. Kept, such a forward would never be replaced.
#[test]
fn a_probe_that_gets_no_real_answer_is_failed() {
    for (label, answer) in [
        ("close", Answer::Close),
        ("half a status line", Answer::Garbage),
        ("not HTTP", Answer::Junk),
    ] {
        let route = answering_fixture(answer);
        let lane = route.fork().unwrap();
        assert_eq!(route.probe(), crate::tmux_ssh::Probe::Failed, "{label}");
        drop(lane);
        route.shutdown_fixture().unwrap();
    }
}

/// Card #886, review N1: after a wake or a network change every SSH route is
/// probed at once (`probe_routes`). A route that answers is kept; one that
/// answers with an error is replaced; one that misses (silent) is probed
/// once more and kept if that answers, replaced if it misses again. The
/// forks already handed out end with a replaced route, so their lanes
/// reconnect through a new forward.
#[test]
fn a_wake_probe_replaces_a_route_only_on_a_failure_or_two_misses() {
    let slow = Duration::from_secs(4);
    for (label, answer, expected) in [
        ("answers", Answer::After(Duration::ZERO), Probed::Kept),
        (
            "one miss, then answers",
            Answer::SlowOnce(slow),
            Probed::Kept,
        ),
        ("two misses", Answer::After(slow), Probed::Replaced),
        ("an error status", Answer::Status(503), Probed::Replaced),
        ("not HTTP", Answer::Junk, Probed::Replaced),
    ] {
        let slot: RouteSlot = Mutex::new(Some(answering_fixture(answer)));
        let before = slot.lock().unwrap().as_ref().unwrap().generation();
        let owner = slot.lock().unwrap().as_ref().unwrap().fork().unwrap();
        assert_eq!(probe_route(&slot), expected, "{label}");
        let now = slot
            .lock()
            .unwrap()
            .as_ref()
            .map(RemoteTransport::generation);
        if expected == Probed::Kept {
            assert_eq!(now, Some(before), "{label}");
            assert!(owner.capability_route().is_ok(), "{label}");
            drop(owner);
            slot.lock()
                .unwrap()
                .take()
                .unwrap()
                .shutdown_fixture()
                .unwrap();
        } else {
            assert_eq!(now, None, "{label}: the dead route was kept");
            assert!(
                owner.capability_route().is_err(),
                "{label}: its lanes live on"
            );
        }
    }
    assert_eq!(probe_route(&Mutex::new(None)), Probed::Gone);
}

/// The wake probe runs every route side by side, so a slow machine does not
/// hold up the others: two routes that each miss twice (about 5 s apiece)
/// take about 5 s together.
#[test]
fn a_wake_probe_probes_every_route_side_by_side() {
    let slow = Duration::from_secs(4);
    let routes: Vec<SharedRoute> = [
        Answer::After(Duration::ZERO),
        Answer::After(slow),
        Answer::After(slow),
    ]
    .into_iter()
    .map(|answer| Arc::new(Mutex::new(Some(answering_fixture(answer)))))
    .collect();
    let started = std::time::Instant::now();
    let probed = probe_each(&routes);
    assert_eq!(probed, [Probed::Kept, Probed::Replaced, Probed::Replaced]);
    assert!(
        started.elapsed() < crate::tmux_ssh::PROOF_LIMIT * 3,
        "one route at a time: {:?}",
        started.elapsed()
    );
    routes[0]
        .lock()
        .unwrap()
        .take()
        .unwrap()
        .shutdown_fixture()
        .unwrap();
}

/// A route replaced while its wake probe ran (a discovery found it dead and
/// opened another) is not the probe's to end: the probe leaves the new one.
#[test]
fn a_wake_probe_leaves_a_route_that_replaced_the_one_it_probed() {
    let slot: SharedRoute = Arc::new(Mutex::new(Some(answering_fixture(Answer::After(
        Duration::from_secs(4),
    )))));
    let swap = {
        let slot = slot.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(1));
            let fresh = answering_fixture(Answer::After(Duration::ZERO));
            slot.lock().unwrap().replace(fresh).unwrap()
        })
    };
    assert_eq!(probe_route(&slot), Probed::Gone);
    let old = swap.join().unwrap();
    assert!(
        slot.lock().unwrap().is_some(),
        "the probe ended the new route"
    );
    old.shutdown_fixture().unwrap();
    slot.lock()
        .unwrap()
        .take()
        .unwrap()
        .shutdown_fixture()
        .unwrap();
}
