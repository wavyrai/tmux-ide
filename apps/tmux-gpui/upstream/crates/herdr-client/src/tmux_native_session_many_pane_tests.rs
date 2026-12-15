//! Capability 126 (many-pane v1): the native session's side of status,
//! warm and faulted panes.
use super::*;

/// #975: a negotiated delivery reaches the controller before any seed, by its
/// generation and nonce, so a status pane can be named.
#[test]
fn a_negotiated_delivery_is_published_before_any_seed() {
    let (listener, options) = fixture();
    let (done_tx, done_rx) = bounded::<()>(1);
    let peer = thread::spawn(move || {
        let _socket = accept(listener);
        let _ = done_rx.recv_timeout(WAIT);
    });
    let session = NativeSession::spawn(options, "workspace".into()).unwrap();
    let negotiated = until(|| {
        session
            .drain()
            .unwrap()
            .negotiated
            .get("pane.test")
            .cloned()
    });
    assert_eq!(negotiated, (INSTANCE.to_owned(), NONCE.to_owned()));
    assert!(session.committed("pane.test").unwrap().is_none());
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}
