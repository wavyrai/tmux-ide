//! #977: acknowledgements never end the session for lack of queue room, and a
//! commit refreshes graphics placements for its own pane only, and an expiry
//! refreshes every pane.
use super::*;
use std::io::Write;

fn presence() -> Command {
    Command::from_json(r#"{"type":"presence"}"#.into()).unwrap()
}

/// One unmasked server text frame.
fn frame(value: &Value) -> Vec<u8> {
    let body = value.to_string().into_bytes();
    let mut out = vec![0x81];
    match body.len() {
        len if len < 126 => out.push(u8::try_from(len).unwrap()),
        len if len <= 0xffff => {
            out.push(126);
            out.extend(u16::try_from(len).unwrap().to_be_bytes());
        }
        len => {
            out.push(127);
            out.extend((len as u64).to_be_bytes());
        }
    }
    out.extend(body);
    out
}

#[allow(clippy::result_large_err)] // tungstenite fixes this callback's error type.
fn accept_unready(listener: TcpListener) -> WebSocket<TcpStream> {
    let (stream, _) = listener.accept().unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    let mut socket =
        tungstenite::accept_hdr(stream, |_request: &Request, mut response: Response| {
            response.headers_mut().insert(
                "Sec-WebSocket-Protocol",
                tmux_stream::SUBPROTOCOL.parse().unwrap(),
            );
            Ok(response)
        })
        .unwrap();
    let _redeem = socket.read().unwrap();
    socket
}

/// Keys fill the command queue while a frame the worker has begun holds every
/// command back. The ACK for a delivery read ahead of that frame must wait for
/// room, not end the session.
#[test]
fn a_full_ack_queue_does_not_end_the_session() {
    let (listener, options) = fixture();
    let (queued_tx, queued_rx) = bounded(1);
    let (resume_tx, resume_rx) = bounded(1);
    let (done_tx, done_rx) = bounded::<()>(1);
    let peer = thread::spawn(move || {
        let mut socket = accept_unready(listener);
        queued_rx.recv_timeout(WAIT).unwrap();
        let mut bytes = Vec::new();
        let ready = json!({"type":"ready","protocolVersion":2,"daemonInstanceId":INSTANCE,
            "requestId":REQUEST,"panes":["pane.test"],"effectiveViewerMode":"read-only"});
        let delivery_ready = json!({"type":"terminal-delivery-ready","pane":"pane.test",
            "negotiation":{"accepted":true,"negotiated":{"protocolVersion":1,
            "encoding":"semantic-compact-v1","richPlacements":true,"generation":INSTANCE,
            "deliveryNonce":NONCE,"alternateScreenProjection":null}}});
        for value in [ready, delivery_ready]
            .into_iter()
            .chain(delivery_on("pane.test", 0, false))
        {
            bytes.extend(frame(&value));
        }
        // The start of one more frame: the worker reads it with the rest and
        // holds every command until it ends.
        let tail = frame(&json!({"type":"layout-snapshot","topologyEpoch":1,"layouts":[]}));
        bytes.extend_from_slice(&tail[..7]);
        socket.get_mut().write_all(&bytes).unwrap();
        resume_rx.recv_timeout(WAIT).unwrap();
        socket.get_mut().write_all(&tail[7..]).unwrap();
        for _ in 0..32 {
            let frame: Value =
                serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(frame["type"], "presence");
        }
        ack(&mut socket, 0);
        let _ = done_rx.recv_timeout(WAIT);
    });
    let session = NativeSession::spawn(options, "workspace".into()).unwrap();
    for _ in 0..32 {
        session.try_send(presence()).unwrap();
    }
    queued_tx.send(()).unwrap();
    // The ACK is queued before the commit is published.
    let status = until(|| {
        let updates = session.drain().unwrap();
        (matches!(updates.status, Status::Failed(_)) || !updates.panes.is_empty())
            .then_some(updates.status)
    });
    assert!(
        !matches!(status, Status::Failed(_)),
        "a full command queue ended the session: {status:?}"
    );
    thread::sleep(Duration::from_millis(100));
    resume_tx.send(()).unwrap();
    until(|| (!session.drain().unwrap().controls.is_empty()).then_some(()));
    assert!(matches!(session.drain().unwrap().status, Status::Ready(_)));
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

/// A commit on one pane recomputes that pane's placements, not every pane's.
#[test]
fn a_commit_refreshes_graphics_for_its_own_pane_only() {
    let (listener, options) = fixture_panes(&["pane.a", "pane.b"]);
    let (seeded_tx, seeded_rx) = bounded(1);
    let (patch_tx, patch_rx) = bounded(1);
    let (done_tx, done_rx) = bounded::<()>(1);
    let peer = thread::spawn(move || {
        let mut socket = accept_panes(listener, &["pane.a", "pane.b"]);
        transaction_on(&mut socket, "pane.a", 0, false);
        ack(&mut socket, 0);
        transaction_on(&mut socket, "pane.b", 0, false);
        ack(&mut socket, 0);
        seeded_tx.send(()).unwrap();
        patch_rx.recv_timeout(WAIT).unwrap();
        transaction_on(&mut socket, "pane.a", 1, false);
        ack(&mut socket, 1);
        let _ = done_rx.recv_timeout(WAIT);
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    seeded_rx.recv_timeout(WAIT).unwrap();
    until(|| revision(&session, "pane.b").map(|_| ()));
    let seeded = session.drain().unwrap();
    assert!(!matches!(seeded.status, Status::Failed(_)));
    assert!(seeded.graphics_placements.contains_key("pane.b"));
    patch_tx.send(()).unwrap();
    until(|| (revision(&session, "pane.a") == Some(2)).then_some(()));
    let patched = session.drain().unwrap();
    assert!(!matches!(patched.status, Status::Failed(_)));
    assert_eq!(
        patched.graphics_placements.keys().collect::<Vec<_>>(),
        vec!["pane.a"],
        "an unchanged pane's placements were recomputed"
    );
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

/// An expired image request raises a refresh of every pane, so a pane that
/// commits nothing asks again while another pane commits.
/// Filter with `--skip slow_`: it waits out the 3 s request timeout.
#[test]
fn slow_an_expired_request_is_retried_for_a_quiet_pane() {
    let (listener, options) = fixture_panes(&["pane.a", "pane.b"]);
    let peer = thread::spawn(move || {
        let mut socket = accept_panes(listener, &["pane.a", "pane.b"]);
        transaction_on(&mut socket, "pane.a", 0, false);
        ack(&mut socket, 0);
        transaction_on(&mut socket, "pane.b", 0, false);
        ack(&mut socket, 0);
        send(
            &mut socket,
            json!({"type":"terminal-graphics","pane":"pane.b","state":graphics_state()}),
        );
        let first: Value =
            serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(first["type"], "terminal-graphics-request");
        assert_eq!(first["pane"], "pane.b");
        let started = Instant::now();
        let mut retried = None;
        let mut acked = 0;
        // Pane A commits once before the request expires; pane B stays quiet.
        let mut patched = false;
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(50)))
            .unwrap();
        while started.elapsed() < Duration::from_secs(6) && retried.is_none() {
            if !patched && started.elapsed() >= Duration::from_millis(1500) {
                transaction_on(&mut socket, "pane.a", 1, false);
                patched = true;
            }
            let Ok(message) = socket.read() else { continue };
            let frame: Value = serde_json::from_str(&message.into_text().unwrap()).unwrap();
            match frame["type"].as_str() {
                Some("terminal-delivery-ack") => acked += 1,
                Some("terminal-graphics-request") => retried = Some((frame, started.elapsed())),
                _ => {}
            }
        }
        (first, retried, acked)
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    let (first, retried, acked) = loop {
        if peer.is_finished() {
            break peer.join().unwrap();
        }
        let _ = session.drain();
        thread::sleep(Duration::from_millis(10));
    };
    let Some((retry, after)) = retried else {
        panic!("pane B never asked again for its expired image");
    };
    assert_eq!(retry, first);
    assert!(
        after >= Duration::from_millis(2900),
        "asked again after {after:?}"
    );
    assert_eq!(acked, 1, "pane A committed {acked} patches");
    session.cancel();
}
