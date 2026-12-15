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

/// Capability 126: the worker publishes the session's faulted panes as the
/// terminal state reports them; a fault is not an unavailable pane.
#[test]
fn a_pane_fault_is_published_until_its_new_delivery() {
    let mut mailbox = Mailbox::new();
    let fault = tmux_stream::PaneFault {
        pane: "pane.a".into(),
        reason: tmux_stream::PaneFaultReason::SinkFailed,
        why: None,
        retry_in_ms: 0,
    };
    let faulted = BTreeMap::from([("pane.a".to_owned(), fault.clone())]);
    publish_locked(&mut mailbox, Outcome::Faults(faulted)).unwrap();
    assert_eq!(mailbox.faulted.get("pane.a"), Some(&fault));
    assert!(mailbox.unavailable.is_empty());
    publish_locked(&mut mailbox, Outcome::Faults(BTreeMap::new())).unwrap();
    assert!(mailbox.faulted.is_empty());
}

/// #975 with #976: a new delivery for a faulted pane names the pane and ends
/// its fault in one outcome; a delivery for a pane that was not faulted
/// leaves the faults as they are.
#[test]
fn a_new_delivery_is_named_and_ends_its_fault() {
    let mut mailbox = Mailbox::new();
    let fault = |pane: &str| tmux_stream::PaneFault {
        pane: pane.into(),
        reason: tmux_stream::PaneFaultReason::Backlog,
        why: None,
        retry_in_ms: 0,
    };
    let both = BTreeMap::from([
        ("pane.a".to_owned(), fault("pane.a")),
        ("pane.b".to_owned(), fault("pane.b")),
    ]);
    publish_locked(&mut mailbox, Outcome::Faults(both)).unwrap();
    let negotiated = |pane: &str, faults| Outcome::Negotiated {
        pane: pane.into(),
        generation: "generation".into(),
        delivery_nonce: "nonce".into(),
        faults,
    };
    publish_locked(&mut mailbox, negotiated("pane.c", None)).unwrap();
    assert_eq!(mailbox.faulted.len(), 2);
    let rest = BTreeMap::from([("pane.b".to_owned(), fault("pane.b"))]);
    publish_locked(&mut mailbox, negotiated("pane.a", Some(rest.clone()))).unwrap();
    assert_eq!(mailbox.faulted, rest);
    assert_eq!(
        mailbox.negotiated.get("pane.a"),
        Some(&("generation".to_owned(), "nonce".to_owned()))
    );
}
