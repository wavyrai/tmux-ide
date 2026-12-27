//! A pane the daemon cuts off and opens again keeps the session: its graphics
//! start over with the new incarnation, and late graphics of the old one are
//! dropped (#1063).
use super::*;

fn seed_of(socket: &mut WebSocket<TcpStream>, pane: &str, incarnation: &str) {
    let [mut envelope, chunk] = delivery_on(pane, 0, false);
    envelope["envelope"]["incarnation"] = json!(incarnation);
    send(socket, envelope);
    send(socket, chunk);
    ack(socket, 0);
}
fn cut_off(socket: &mut WebSocket<TcpStream>, pane: &str) {
    send(
        socket,
        json!({"type":"pane-fault","pane":pane,"reason":"backlog","retryInMs":0}),
    );
}
fn graphics(socket: &mut WebSocket<TcpStream>, pane: &str) {
    send(
        socket,
        json!({"type":"terminal-graphics","pane":pane,"state":graphics_state()}),
    );
}
fn piece(socket: &mut WebSocket<TcpStream>, pane: &str, offset: usize) {
    let data = (offset..offset + 32).map(|v| v as u8).collect::<Vec<_>>();
    send(
        socket,
        json!({"type":"terminal-graphics-blob","pane":pane,"blob":{
        "digest":graphics_state()["images"][0]["digest"],"format":"rgba","width":4,"height":4,"total":64,"offset":offset},"data":STANDARD.encode(data)}),
    );
}
fn requested(socket: &mut WebSocket<TcpStream>, pane: &str) {
    let frame: Value = serde_json::from_str(&socket.read().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(
        (&frame["type"], &frame["pane"]),
        (&json!("terminal-graphics-request"), &json!(pane))
    );
}
fn incarnation(session: &NativeSession, pane: &str) -> Option<String> {
    let committed = session.committed(pane).unwrap()?;
    Some(committed.identity.incarnation.clone())
}
fn alive(session: &NativeSession) -> Updates {
    let updates = session.drain().unwrap();
    if let Status::Failed(error) = &updates.status {
        panic!("the session ended: {error:?}");
    }
    updates
}

/// The order of a flood: cut off, opened again as a new incarnation, first
/// full picture. The other pane stays connected throughout.
#[test]
fn a_pane_cut_off_and_opened_again_does_not_end_the_session() {
    let (listener, options) = fixture_panes(&["pane.a", "pane.b"]);
    let (done_tx, done_rx) = bounded::<()>(1);
    let peer = thread::spawn(move || {
        let mut socket = accept_panes(listener, &["pane.a", "pane.b"]);
        seed_of(&mut socket, "pane.a", "pane:1");
        seed_of(&mut socket, "pane.b", "pane:1");
        cut_off(&mut socket, "pane.a");
        delivery_ready(&mut socket, "pane.a");
        seed_of(&mut socket, "pane.a", "pane:2");
        transaction_on(&mut socket, "pane.b", 1, false);
        ack(&mut socket, 1);
        let _ = done_rx.recv_timeout(WAIT);
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    until(|| {
        alive(&session);
        (incarnation(&session, "pane.a").as_deref() == Some("pane:2")
            && revision(&session, "pane.b") == Some(2))
        .then_some(())
    });
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

/// The daemon finishes sending an image it had begun before the cut-off. No
/// piece of it may reach the new incarnation's image, or end the session.
#[test]
fn late_graphics_of_the_old_incarnation_are_dropped() {
    let (listener, options) = fixture();
    let (done_tx, done_rx) = bounded::<()>(1);
    let peer = thread::spawn(move || {
        let mut socket = accept(listener);
        seed_of(&mut socket, "pane.test", "pane:1");
        graphics(&mut socket, "pane.test");
        requested(&mut socket, "pane.test");
        piece(&mut socket, "pane.test", 0);
        cut_off(&mut socket, "pane.test");
        // Its state and pieces, before the pane is opened again and after.
        graphics(&mut socket, "pane.test");
        piece(&mut socket, "pane.test", 32);
        delivery_ready(&mut socket, "pane.test");
        piece(&mut socket, "pane.test", 32);
        seed_of(&mut socket, "pane.test", "pane:2");
        graphics(&mut socket, "pane.test");
        // The new incarnation asks for the whole image itself.
        requested(&mut socket, "pane.test");
        piece(&mut socket, "pane.test", 32);
        piece(&mut socket, "pane.test", 0);
        piece(&mut socket, "pane.test", 32);
        let _ = done_rx.recv_timeout(WAIT);
    });
    let session = NativeSession::spawn_with_graphics(options, "workspace".into()).unwrap();
    let mut events = Vec::new();
    until(|| {
        events.extend(alive(&session).graphics);
        let verified = |event: &GraphicsEvent| matches!(event, GraphicsEvent::Chunk(chunk) if chunk.complete_verified);
        events.iter().any(verified).then_some(())
    });
    let seen = events
        .iter()
        .map(|event| match event {
            GraphicsEvent::Chunk(chunk) => Some(chunk.metadata.blob.offset),
            GraphicsEvent::Invalidate(_) => None,
        })
        .collect::<Vec<_>>();
    // The begun image is withdrawn, then arrives whole for the new incarnation.
    assert_eq!(seen, [Some(0), None, Some(0), Some(32)]);
    let images = events.iter().filter_map(|event| match event {
        GraphicsEvent::Chunk(chunk) => Some(chunk.metadata.image.clone()),
        GraphicsEvent::Invalidate(_) => None,
    });
    let images = images.collect::<Vec<_>>();
    assert_ne!(images[0], images[1]);
    assert_eq!(images[1], images[2]);
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}
