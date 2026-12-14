//! #977: acknowledgements never end the session for lack of queue room.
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
