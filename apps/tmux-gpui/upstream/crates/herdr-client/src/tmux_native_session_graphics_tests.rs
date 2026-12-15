//! The native session's graphics: chunk requests and verification, the
//! graphics mailbox bounds, and expiry while model events keep coming.
use super::*;

#[test]
fn graphics_worker_requests_and_verifies_chunks_without_raw_control_backlog() {
    let (listener, options) = fixture();
    let (sent_tx, sent_rx) = bounded(1);
    let (done_tx, done_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept(listener);
        transaction(&mut socket, 0, false);
        ack(&mut socket, 0);
        let state = graphics_state();
        send(
            &mut socket,
            json!({"type":"terminal-graphics","pane":"pane.test","state":state}),
        );
        let request: Value =
            serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(request["type"], "terminal-graphics-request");
        assert_eq!(request["pane"], "pane.test");
        let image = &state["images"][0];
        for offset in [0, 32] {
            let data = (offset..offset + 32).map(|v| v as u8).collect::<Vec<_>>();
            send(
                &mut socket,
                json!({"type":"terminal-graphics-blob","pane":"pane.test","blob":{
                "digest":image["digest"],"format":"rgba","width":4,"height":4,"total":64,"offset":offset},"data":STANDARD.encode(data)}),
            );
        }
        sent_tx.send(()).unwrap();
        let retry: Value =
            serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(retry["type"], "terminal-graphics-request");
        assert_eq!(retry["digests"], request["digests"]);
        done_rx.recv_timeout(WAIT).unwrap();
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    sent_rx.recv_timeout(WAIT).unwrap();
    until(|| (session.shared.lock().unwrap().graphics.len() == 2).then_some(()));
    let updates = session.drain().unwrap();
    assert!(updates.controls.is_empty());
    assert!(updates.cell_pixels && updates.precise_cell_pixels);
    assert_eq!(updates.graphics_placements["pane.test"].placements.len(), 1);
    let placement_identity = &updates.graphics_placements["pane.test"].identity;
    assert!(Arc::ptr_eq(
        placement_identity,
        &updates.panes["pane.test"].identity
    ));
    assert!(Arc::ptr_eq(
        placement_identity,
        &session.committed("pane.test").unwrap().unwrap().identity,
    ));
    assert_eq!(
        updates.graphics_placements["pane.test"]
            .identity
            .canonical_revision,
        1
    );
    let flags = updates
        .graphics
        .iter()
        .map(|event| match event {
            GraphicsEvent::Chunk(chunk) => chunk.complete_verified,
            _ => panic!("chunk expected"),
        })
        .collect::<Vec<_>>();
    assert_eq!(flags, vec![false, true]);
    session
        .graphics_missing(vec![
            graphics_state()["images"][0]["digest"]
                .as_str()
                .unwrap()
                .into(),
        ])
        .unwrap();
    until(|| (!session.shared.lock().unwrap().graphics.is_empty()).then_some(()));
    assert!(matches!(
        session.drain().unwrap().graphics[0],
        GraphicsEvent::Invalidate(_)
    ));
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

#[test]
fn unoffered_graphics_fails_closed_and_retires_current_snapshots() {
    let (listener, options) = fixture();
    let (done_tx, done_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept(listener);
        transaction(&mut socket, 0, false);
        ack(&mut socket, 0);
        send(
            &mut socket,
            json!({"type":"terminal-graphics","pane":"pane.test","state":graphics_state()}),
        );
        done_rx.recv_timeout(WAIT).unwrap();
    });
    let session = NativeSession::spawn(options, "workspace".into()).unwrap();
    until(|| matches!(session.drain().unwrap().status, Status::Failed(_)).then_some(()));
    assert!(session.snapshot("pane.test").unwrap().is_none());
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

#[test]
fn saturated_graphics_mailbox_fails_closed_without_dropping_invalidations() {
    let mut mailbox = Mailbox::new();
    for _ in 0..GRAPHICS_COUNT {
        mailbox
            .graphics_event(GraphicsEvent::Invalidate(vec!["a".repeat(32)]))
            .unwrap();
    }
    assert!(matches!(
        mailbox.graphics_event(GraphicsEvent::Invalidate(vec!["b".repeat(32)])),
        Err(Error::GraphicsBacklog)
    ));
    assert_eq!(mailbox.graphics.len(), GRAPHICS_COUNT);
    mailbox.retire(Status::Failed(Arc::new(Error::GraphicsBacklog)));
    assert!(mailbox.graphics.is_empty());
    assert_eq!(mailbox.graphics_bytes, 0);
    assert!(matches!(
        mailbox.graphics_event(GraphicsEvent::Invalidate(vec![])),
        Err(Error::Cancelled)
    ));
}

#[test]
fn framed_graphics_saturation_retires_partial_images_and_canonical_state() {
    let (listener, options) = fixture();
    let (done_tx, done_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept(listener);
        transaction(&mut socket, 0, false);
        ack(&mut socket, 0);
        let state = graphics_state();
        send(
            &mut socket,
            json!({"type":"terminal-graphics","pane":"pane.test","state":state}),
        );
        let _request = socket.read().unwrap();
        for offset in 0..33 {
            send(
                &mut socket,
                json!({"type":"terminal-graphics-blob","pane":"pane.test","blob":{
                "digest":state["images"][0]["digest"],"format":"rgba","width":4,"height":4,"total":64,"offset":offset},"data":STANDARD.encode([offset as u8])}),
            );
        }
        done_rx.recv_timeout(WAIT).unwrap();
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    until(|| matches!(session.shared.lock().unwrap().status, Status::Failed(_)).then_some(()));
    let updates = session.drain().unwrap();
    assert!(
        matches!(updates.status,Status::Failed(error) if matches!(*error,Error::GraphicsBacklog))
    );
    assert!(updates.graphics.is_empty() && updates.graphics_placements.is_empty());
    assert!(session.snapshot("pane.test").unwrap().is_none());
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

#[test]
fn graphics_expiry_runs_while_model_event_channel_remains_busy() {
    let (listener, options) = fixture();
    let (started_tx, started_rx) = bounded(1);
    let (retry_tx, retry_rx) = bounded(1);
    let (done_tx, done_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept(listener);
        transaction(&mut socket, 0, false);
        ack(&mut socket, 0);
        send(
            &mut socket,
            json!({"type":"terminal-graphics","pane":"pane.test","state":graphics_state()}),
        );
        let first: Value =
            serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(first["type"], "terminal-graphics-request");
        started_tx.send(()).unwrap();
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(6)))
            .unwrap();
        let retry: Value =
            serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(retry, first);
        retry_tx.send(()).unwrap();
        done_rx.recv_timeout(WAIT).unwrap();
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    started_rx.recv_timeout(WAIT).unwrap();
    // Keep one real model input queue ready. Empty notices neither invalidate the image
    // nor reset its timeout, but formerly prevented select!'s idle default from running.
    let notices = session.graphics_missing.clone();
    let producer = thread::spawn(move || {
        let mut sent = 0;
        while notices
            .send_timeout(Vec::new(), Duration::from_millis(100))
            .is_ok()
        {
            sent += 1;
        }
        sent
    });
    retry_rx.recv_timeout(Duration::from_secs(6)).unwrap();
    session.cancel();
    assert!(producer.join().unwrap() > 100);
    done_tx.send(()).unwrap();
    peer.join().unwrap();
    until(|| (Arc::strong_count(&session.shared) == 1).then_some(()));
}
