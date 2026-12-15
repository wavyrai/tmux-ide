#![allow(clippy::unwrap_used)]
//! #978: a dropped 126 stream's bases, the next stream's first patch on them,
//! and the viewport it asked for.
use super::super::tests::fixture;
use super::*;
use crate::tmux_stream::Event;
use crate::tmux_terminal::{Outcome, TerminalState};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json, value::to_raw_value};
use std::time::Duration;

const PANE: &str = "pane.test";
const OLD: &str = "f8da3f73-66c3-4621-bf6f-547ee1d5fd1c";
const NEW: &str = "0b6f2d6e-3c55-4f43-9d7a-8f1c4b0e2a11";

fn vectors() -> Vec<Value> {
    serde_json::from_str(include_str!("tmux_delivery/tests/vectors.json")).unwrap()
}
fn state(generation: &str, workspace: &str) -> TerminalState {
    let mut state =
        TerminalState::new(generation.into(), workspace.into(), vec![PANE.into()]).unwrap();
    let ready = json!({"type":"ready","protocolVersion":2,"daemonInstanceId":generation,
        "requestId":"request","panes":[PANE],"effectiveViewerMode":"read-only"});
    state
        .apply(Event::Ready(serde_json::from_value(ready).unwrap()))
        .unwrap();
    state
}
fn negotiation(generation: &str, nonce: &str) -> Box<serde_json::value::RawValue> {
    to_raw_value(&json!({"accepted":true,
        "negotiated":{"protocolVersion":1,"encoding":"semantic-compact-v1","richPlacements":true,
        "generation":generation,"deliveryNonce":nonce}}))
    .unwrap()
}
/// Vector `index` as one delivery: the seed (0) or the patch on it (1).
fn deliver(
    state: &mut TerminalState,
    generation: &str,
    workspace: &str,
    nonce: &str,
    index: usize,
) -> Outcome {
    let v = &vectors()[index];
    let wire = v["wire"].as_str().unwrap();
    let envelope = json!({"type":"terminal.delivery","workspaceName":workspace,"semanticPaneId":PANE,
        "generation":generation,"incarnation":"pane:1","deliveryNonce":nonce,
        "transactionId":"cc840bc1-d8af-4764-a586-c95befc44701","protocolVersion":1,"encoding":"semantic-compact-v1",
        "frame":if index==0 {"seed"} else {"patch"},"baseRevision":if index==0 {Value::Null} else {json!(1)},
        "canonicalRevision":index+1,"canonicalStateHash":v["canonicalHash"],"representationHash":v["representationHash"],
        "representationBytes":wire.len(),"chunkCount":1,"canonicalEquivalent":true,"history":"complete","richPlacements":true});
    let envelope = Event::Envelope {
        pane: PANE.into(),
        envelope: to_raw_value(&envelope).unwrap(),
    };
    // A patch on no base is refused as its envelope arrives.
    match state.apply(envelope).unwrap() {
        Outcome::Pending => {}
        refused => return refused,
    }
    state
        .apply(Event::Chunk {
            pane: PANE.into(),
            transaction_id: "cc840bc1-d8af-4764-a586-c95befc44701".into(),
            index: 0,
            data: STANDARD.encode(wire),
        })
        .unwrap()
}
/// The first stream's base for the pane, after its seed: revision 1.
fn base(generation: &str, workspace: &str) -> Base {
    let mut first = state(generation, workspace);
    (first.apply(Event::DeliveryReady {
        pane: PANE.into(),
        negotiation: negotiation(generation, OLD),
    }))
    .unwrap();
    let Outcome::Updated {
        snapshot: Some(snapshot),
        ack,
        ..
    } = deliver(&mut first, generation, workspace, OLD, 0)
    else {
        panic!("the seed commits");
    };
    Base {
        delivery_nonce: OLD.into(),
        incarnation: ack.incarnation,
        revision: ack.canonical_revision,
        hash: ack.canonical_state_hash,
        snapshot,
    }
}
/// The next stream's ready frame for the pane, resumed from `revision` and
/// `hash`, then the daemon's first frame: the patch on revision 1.
fn resumed_then_patch(generation: &str, workspace: &str, revision: u64, hash: &str) -> Outcome {
    let mut next = state(generation, workspace);
    (next.apply(Event::ResumedReady {
        pane: PANE.into(),
        negotiation: negotiation(generation, NEW),
        revision,
        hash: hash.into(),
    }))
    .unwrap();
    deliver(&mut next, generation, workspace, NEW, 1)
}

#[test]
fn a_resumed_pane_takes_the_first_patch_on_its_held_base_with_no_nack() {
    let (generation, workspace) = ("generation", "workspace.resume.match");
    let base = base(generation, workspace);
    let (revision, hash) = (base.revision, base.hash.clone());
    hold(generation, workspace, [(PANE.into(), base)].into(), None);
    let outcome = resumed_then_patch(generation, workspace, revision, &hash);
    let Outcome::Updated { ack, .. } = outcome else {
        panic!("the first patch applies to the held base");
    };
    assert_eq!(ack.canonical_revision, 2);
    assert_eq!(ack.delivery_nonce, NEW);
    // Taken once, and the controller's committed state for the new nonce.
    assert!(cursors(generation, workspace).is_empty());
    let landed = landed(generation, workspace, PANE, NEW).unwrap();
    assert_eq!(landed.identity.canonical_revision, 1);
    assert_eq!(landed.identity.canonical_state_hash, hash);
}

#[test]
fn a_resumed_pane_whose_base_does_not_match_is_seeded_as_before() {
    let generation = "generation";
    for (workspace, revision, hash, held_by) in [
        ("workspace.resume.hash", 1, "other-hash", generation),
        ("workspace.resume.revision", 2, "", generation),
        ("workspace.resume.instance", 1, "", "another-generation"),
    ] {
        let base = base(generation, workspace);
        let hash = if hash.is_empty() {
            base.hash.clone()
        } else {
            hash.to_owned()
        };
        hold(held_by, workspace, [(PANE.into(), base)].into(), None);
        let outcome = resumed_then_patch(generation, workspace, revision, &hash);
        assert!(
            matches!(&outcome, Outcome::Reseed { nack, .. } if nack.reason == "gap"),
            "{workspace}: a patch on an unknown base is NACKed and reseeded"
        );
    }
}

fn quiet(observed: &std::sync::mpsc::Receiver<Value>) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = observed.recv_timeout(Duration::from_millis(300)) {
        frames.push(frame);
    }
    frames
}

fn held(cols: u16, rows: u16) -> Option<Viewport> {
    Some(Viewport {
        cols,
        rows,
        cell_pixels: Some(CellPixels {
            width: 8,
            height: 16,
            precise: None,
        }),
    })
}

#[test]
fn a_held_viewport_is_sent_as_before_until_a_pane_resumed() {
    let (mut c, _observed, _response, _peer) = fixture();
    c.held_viewport = held(100, 30);
    c.poll(1).unwrap();
    assert!(!c.resume_confirmed);
    assert_eq!(c.sent_cell_pixels, None);
    c.viewport(100, 30, 2).unwrap();
    assert!(matches!(c.viewport, Some((100, 30, _, _))));
}

#[test]
fn the_viewport_the_dropped_stream_asked_for_is_not_sent_again() {
    // The fixture's stream is of this generation.
    let (generation, workspace) = (super::super::tests::GEN, "workspace.resume.viewport");
    let base = base(generation, workspace);
    let (mut c, observed, _response, _peer) = fixture();
    c.visibility = super::super::visibility::Visibility::new(true);
    c.stream = (generation.into(), workspace.into());
    c.held_viewport = held(100, 30);
    // The daemon resumed a pane: the same state, so the same size.
    hold(generation, workspace, BTreeMap::new(), None);
    let store = Store::resumed(Arc::clone(&base.snapshot), base.revision, base.hash.clone());
    land(
        generation,
        workspace,
        "left",
        NEW,
        &base.incarnation,
        &store,
    );
    c.session.push_negotiated("left", generation, NEW);
    c.poll(1).unwrap();
    quiet(&observed);
    assert!(c.resume_confirmed);
    assert_eq!(c.sent_cell_pixels, held(100, 30).unwrap().cell_pixels);
    c.viewport(100, 30, 1).unwrap();
    assert!(c.viewport.is_none());
    assert!(quiet(&observed).is_empty());
    // Another size is asked for as before.
    c.viewport(120, 30, 2).unwrap();
    assert!(matches!(c.viewport, Some((120, 30, _, _))));
    // The held size is not held once another was asked for.
    c.viewport(100, 30, 3).unwrap();
    assert!(matches!(c.viewport, Some((100, 30, _, _))));
}

#[test]
fn a_retired_126_stream_holds_its_bases_and_viewport_for_the_next() {
    let (generation, workspace) = ("generation.retired", "workspace.resume.retired");
    let base = base(generation, workspace);
    let (mut c, _observed, _response, _peer) = fixture();
    c.stream = (generation.into(), workspace.into());
    c.asked_viewport = Some((100, 30));
    let committed = Arc::new(CommittedPane {
        snapshot: Some(Arc::clone(&base.snapshot)),
        identity: Arc::new(CommittedIdentity {
            generation: generation.into(),
            incarnation: base.incarnation.clone(),
            delivery_nonce: OLD.into(),
            canonical_revision: base.revision,
            canonical_state_hash: base.hash.clone(),
        }),
    });
    c.current.insert("left".into(), Arc::clone(&committed));
    // Without 126 nothing is held.
    c.retire();
    assert!(cursors(generation, workspace).is_empty());
    c.retired = false;
    c.current.insert("left".into(), committed);
    c.visibility = super::super::visibility::Visibility::new(true);
    c.retire();
    assert_eq!(
        cursors(generation, workspace),
        [
            json!({"pane":"left","deliveryNonce":OLD,"incarnation":base.incarnation,
            "revision":base.revision,"hash":base.hash})
        ]
    );
    assert_eq!(
        viewport(generation, workspace),
        Some(Viewport {
            cols: 100,
            rows: 30,
            cell_pixels: None
        })
    );
    assert_eq!(viewport("another-generation", workspace), None);
    // A new 126 controller to the same instance starts with it as sent.
    assert_eq!(
        at_spawn(true, generation, workspace).map(|held| (held.cols, held.rows)),
        Some((100, 30))
    );
    assert_eq!(at_spawn(false, generation, workspace), None);
}

#[test]
fn a_resumed_pane_the_daemon_sends_nothing_for_is_shown_from_its_held_state() {
    // The fixture's stream is of this generation.
    let (generation, workspace) = (super::super::tests::GEN, "workspace.resume.unchanged");
    let base = base(generation, workspace);
    let (mut c, _observed, _response, _peer) = fixture();
    c.visibility = super::super::visibility::Visibility::new(true);
    c.stream = (generation.into(), workspace.into());
    hold(generation, workspace, BTreeMap::new(), None);
    let store = Store::resumed(Arc::clone(&base.snapshot), base.revision, base.hash.clone());
    land(
        generation,
        workspace,
        "left",
        NEW,
        &base.incarnation,
        &store,
    );
    c.session.push_negotiated("left", generation, NEW);
    c.poll(1).unwrap();
    let left = c.current.get("left").unwrap();
    assert_eq!(left.identity.delivery_nonce, NEW);
    assert_eq!(left.identity.canonical_revision, base.revision);
    assert!(Arc::ptr_eq(left.snapshot.as_ref().unwrap(), &base.snapshot));
    assert!(c.resume_confirmed);
}

#[test]
fn held_bases_are_let_go_after_their_minute() {
    let (generation, workspace) = ("generation.expired", "workspace.resume.expired");
    let at = |age: Duration| {
        hold(
            generation,
            workspace,
            [(PANE.into(), base(generation, workspace))].into(),
            None,
        );
        let mut held = HELD.lock().unwrap();
        let entry = (held.iter_mut())
            .find(|entry| entry.workspace == workspace)
            .unwrap();
        entry.at = Instant::now().checked_sub(age).unwrap();
    };
    at(HOLD - Duration::from_secs(1));
    assert_eq!(cursors(generation, workspace).len(), 1, "within its minute");
    at(HOLD);
    assert!(
        cursors(generation, workspace).is_empty(),
        "its minute is up"
    );
    assert_eq!(HOLD, Duration::from_secs(60));
}

#[test]
fn a_resumed_pane_with_a_frame_in_the_same_poll_shows_the_frame() {
    let (generation, workspace) = (super::super::tests::GEN, "workspace.resume.samepoll");
    let ws2 = "workspace.resume.samepoll.patch";
    let base2 = base(generation, ws2);
    let (r2, h2) = (base2.revision, base2.hash.clone());
    hold(generation, ws2, [(PANE.into(), base2)].into(), None);
    let Outcome::Updated {
        snapshot: Some(patched),
        ack,
        ..
    } = resumed_then_patch(generation, ws2, r2, &h2)
    else {
        panic!("no patch outcome");
    };
    let base = base(generation, workspace);
    let (mut c, _observed, _response, _peer) = fixture();
    c.visibility = super::super::visibility::Visibility::new(true);
    c.stream = (generation.into(), workspace.into());
    hold(generation, workspace, BTreeMap::new(), None);
    let store = Store::resumed(Arc::clone(&base.snapshot), base.revision, base.hash.clone());
    land(
        generation,
        workspace,
        "left",
        NEW,
        &base.incarnation,
        &store,
    );
    c.session.push_negotiated("left", generation, NEW);
    let committed = Arc::new(CommittedPane {
        snapshot: Some(Arc::clone(&patched)),
        identity: Arc::new(CommittedIdentity {
            generation: generation.into(),
            incarnation: ack.incarnation.clone(),
            delivery_nonce: NEW.into(),
            canonical_revision: ack.canonical_revision,
            canonical_state_hash: ack.canonical_state_hash.clone(),
        }),
    });
    c.session.push_commit("left", Arc::clone(&committed));
    let update = c.poll(1).unwrap();
    assert!(
        c.resume_confirmed,
        "the resumed pane confirms the held viewport"
    );
    let left = c.current.get("left").unwrap();
    assert_eq!(
        left.identity.canonical_revision, ack.canonical_revision,
        "current is the frame"
    );
    let shown = update.panes.get("left").expect("the frame is shown");
    assert!(Arc::ptr_eq(shown.snapshot.as_ref().unwrap(), &patched));
}
