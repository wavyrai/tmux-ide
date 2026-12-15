#![allow(clippy::unwrap_used)]
//! PM, 17 Nov: panes of windows that are not on screen are marked `hidden`, so
//! the daemon sends them nothing until their window is shown again.
use super::super::tests::{TOKEN, fixture};
use super::*;
use serde_json::{Value, json};
use std::time::Duration;

/// `left` in window.one, `right` in window.two.
fn two_windows(epoch: u64) -> Value {
    let window = |id: &str, pane: &str, current: bool| {
        json!({"type":"layout","semanticWindowId":id,"windowName":id,"currentWindow":current,
            "cols":4,"rows":2,"zoomed":false,"paneBorderStatus":"off","modeKeys":null,
            "panes":[{"pane":pane,"left":0,"top":0,"width":4,"height":2,"active":true}]})
    };
    json!({"type":"layout-snapshot","topologyEpoch":epoch,
        "layouts":[window("window.one","left",true), window("window.two","right",false)],
        "windowLinks":{"liveSessionId":"live-session.aaaaaaaaaaaaaaaaaaaa","linkRevision":1,
        "activeLinkId":"window-link.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "links":[{"linkId":"window-link.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","semanticWindowId":"window.one","displayIndex":0},
                 {"linkId":"window-link.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","semanticWindowId":"window.two","displayIndex":1}]}})
}
/// The visibility frames the peer saw, by pane.
fn sent(
    observed: &std::sync::mpsc::Receiver<Value>,
    response: &std::sync::mpsc::Sender<Value>,
) -> Vec<(String, String)> {
    frames(observed, response)
        .into_iter()
        .map(|frame| {
            (
                frame["pane"].as_str().unwrap().to_owned(),
                frame["visibility"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}
fn frames(
    observed: &std::sync::mpsc::Receiver<Value>,
    response: &std::sync::mpsc::Sender<Value>,
) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = observed.recv_timeout(Duration::from_millis(300)) {
        // The fixture's peer waits for one answer per frame before it reads on.
        response
            .send(json!({"type":"authority-snapshot","snapshot":super::super::tests::authority()}))
            .unwrap();
        if frame["type"] == "terminal-delivery-visibility" {
            assert_eq!(frame["workspaceName"], "workspace");
            frames.push(frame);
        }
    }
    frames
}

#[test]
fn a_pane_in_a_window_not_on_screen_is_hidden_and_shown_again_with_its_window() {
    let (mut c, observed, response, _peer) = fixture();
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    assert_eq!(
        sent(&observed, &response),
        [("right".into(), "hidden".into())]
    );
    // Nothing changed: nothing more is sent.
    c.poll(2).unwrap();
    assert!(sent(&observed, &response).is_empty());
    // The other window is shown: its pane is visible again, the first hidden.
    c.selected = "right".into();
    c.poll(3).unwrap();
    let mut frames = sent(&observed, &response);
    frames.sort();
    assert_eq!(
        frames,
        [
            ("left".into(), "hidden".into()),
            ("right".into(), "visible".into())
        ]
    );
}

/// Panes side by side in the window on screen are all visible: nothing is sent.
#[test]
fn panes_of_the_window_on_screen_are_left_visible() {
    let (mut c, observed, response, _peer) = fixture();
    c.poll(1).unwrap();
    assert!(sent(&observed, &response).is_empty());
}

fn regions(update: &Update) -> Vec<String> {
    (update.window.as_ref())
        .map(|window| {
            window
                .paint
                .regions
                .iter()
                .map(|r| r.pane.clone())
                .collect()
        })
        .unwrap_or_default()
}
/// `pane`'s next committed state: a later revision, or a new delivery.
fn commit(c: &Controller, pane: &str, revision: u64, nonce: &str) {
    let old = c.current[pane].clone();
    c.session.push_commit(
        pane,
        Arc::new(CommittedPane {
            snapshot: old.snapshot.clone(),
            identity: Arc::new(tmux_native_session::CommittedIdentity {
                generation: old.identity.generation.clone(),
                incarnation: old.identity.incarnation.clone(),
                delivery_nonce: nonce.into(),
                canonical_revision: revision,
                canonical_state_hash: old.identity.canonical_state_hash.clone(),
            }),
        }),
    );
}
/// The window on screen moves to `pane`'s, as a landed selection does.
fn show(c: &mut Controller, pane: &str, epoch: u64) {
    c.selected = pane.into();
    c.presentation = Presentation::new(pane.into()).unwrap();
    c.session.push_control(two_windows(epoch));
}

/// Review of ae2ac5e8 (blocking 1): a window shown again never paints a hidden
/// pane's old state while its fresh state comes within the bound: the window
/// being left stays up until then.
#[test]
fn a_window_shown_again_waits_for_its_fresh_state_and_never_paints_the_old() {
    let (mut c, observed, response, _peer) = fixture();
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    assert_eq!(
        sent(&observed, &response),
        [("right".into(), "hidden".into())]
    );
    show(&mut c, "right", 2);
    let held = c.poll(10).unwrap();
    assert_eq!(
        regions(&held),
        ["left"],
        "the old state of right was painted"
    );
    assert!(!held.window.as_ref().unwrap().coherent);
    commit(&c, "right", 2, TOKEN);
    let shown = c.poll(60).unwrap();
    assert_eq!(regions(&shown), ["right"]);
    assert_eq!(c.current["right"].identity.canonical_revision, 2);
}

/// No fresh state within the bound (nothing changed while hidden, or a slow
/// link): the window is shown with what there is, never left blank or held.
#[test]
fn a_window_shown_again_is_painted_after_the_bound_without_fresh_state() {
    let (mut c, observed, response, _peer) = fixture();
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    sent(&observed, &response);
    show(&mut c, "right", 2);
    assert_eq!(regions(&c.poll(10).unwrap()), ["left"]);
    assert_eq!(regions(&c.poll(10 + REVEAL_MS - 1).unwrap()), ["left"]);
    assert_eq!(regions(&c.poll(10 + REVEAL_MS).unwrap()), ["right"]);
}

/// Review of ae2ac5e8 (blocking 2): a new delivery for a hidden pane (reseed,
/// new incarnation) starts visible on the daemon, so it is hidden again.
#[test]
fn a_new_delivery_of_a_hidden_pane_is_hidden_again() {
    let (mut c, observed, response, _peer) = fixture();
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    assert_eq!(
        sent(&observed, &response),
        [("right".into(), "hidden".into())]
    );
    let renewed = "0f6c4cf1-7b9b-4d8e-9a39-2b1f7d6c0e11";
    commit(&c, "right", 1, renewed);
    c.poll(2).unwrap();
    let again = frames(&observed, &response);
    assert_eq!(again.len(), 1, "{again:?}");
    assert_eq!(again[0]["pane"], "right");
    assert_eq!(again[0]["visibility"], "hidden");
    assert_eq!(again[0]["deliveryNonce"], renewed);
}

/// PM, 17 Nov: the hold is twice the round trip, at least a display frame, at
/// most REVEAL_MS; the cap until the round trip is known.
#[test]
fn the_hold_follows_the_round_trip_within_a_frame_and_the_cap() {
    let (mut c, _observed, _response, _peer) = fixture();
    assert_eq!(c.reveal_ms(1), REVEAL_MS, "no round trip known yet");
    for (rtt, hold) in [(5, FRAME_MS), (30, 60), (74, 148), (200, REVEAL_MS)] {
        c.visibility.ack_rtt = Some((0, rtt));
        assert_eq!(c.reveal_ms(1), hold, "rtt {rtt}");
    }
    // An ACK's round trip goes stale; then the cap holds again.
    c.visibility.ack_rtt = Some((0, 30));
    assert_eq!(c.reveal_ms(10_000), REVEAL_MS);
}

/// With a 30 ms round trip the window is held for 60 ms, not 150.
#[test]
fn a_window_shown_again_is_held_for_two_round_trips() {
    let (mut c, observed, response, _peer) = fixture();
    c.visibility.ack_rtt = Some((0, 30));
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    sent(&observed, &response);
    show(&mut c, "right", 2);
    assert_eq!(regions(&c.poll(10).unwrap()), ["left"]);
    assert_eq!(regions(&c.poll(69).unwrap()), ["left"]);
    assert_eq!(regions(&c.poll(70).unwrap()), ["right"]);
}

/// Input ACKs measure the round trip while keys flow.
#[test]
fn an_input_ack_measures_the_round_trip() {
    let (mut c, _observed, _response, _peer) = fixture();
    c.visibility.input_sent("left", 7, 100);
    c.visibility.inputs_answered(
        &[InputCompletion {
            pane: "left".into(),
            sequence: 7,
            result: tmux_control::InputResult::Ok,
        }],
        124,
    );
    assert_eq!(c.visibility.ack_rtt, Some((124, 24)));
    assert_eq!(c.reveal_ms(130), 48);
}

/// The generation the fixture's daemon serves.
const GENERATION: &str = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";
/// A delivery of `right` the daemon negotiated and never seeded.
const UNSEEDED: &str = "3b8f2a51-0c4e-4f7a-9d21-6e5c8b7a9f10";

/// #975: with 126, a status pane is named by its negotiated delivery (no seed,
/// so the generation stands in for the incarnation), its window shown again
/// waits for its first seed, and the pane left goes warm.
#[test]
fn many_pane_names_a_status_pane_by_its_delivery_and_warms_the_pane_left() {
    let (mut c, observed, response, _peer) = fixture();
    c.visibility.many_pane = true;
    c.session.push_negotiated("left", GENERATION, TOKEN);
    c.session.push_negotiated("right", GENERATION, UNSEEDED);
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    // Each delivery is told once: 126 opened it in the state the request named.
    let first = frames(&observed, &response);
    let told: Vec<_> = (first.iter())
        .map(|f| {
            (
                f["pane"].as_str().unwrap(),
                f["visibility"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(told, [("left", "visible"), ("right", "hidden")]);
    assert_eq!(first[1]["deliveryNonce"], UNSEEDED);
    assert_eq!(first[1]["incarnation"], GENERATION);
    // A delivery told its state for the first time is no window shown again.
    assert!(!c.reveal_hold());
    c.poll(2).unwrap();
    assert!(sent(&observed, &response).is_empty());
    // Its window is shown: the status pane is made visible and the window
    // waits for its first seed; the pane left goes warm.
    show(&mut c, "right", 2);
    c.poll(3).unwrap();
    let mut shown = sent(&observed, &response);
    shown.sort();
    assert_eq!(
        shown,
        [
            ("left".into(), "background".into()),
            ("right".into(), "visible".into())
        ]
    );
    assert!(c.reveal_hold(), "waits for the first seed");
    commit(&c, "right", 1, UNSEEDED);
    c.poll(4).unwrap();
    assert!(!c.reveal_hold(), "the first seed is the fresh state");
}

/// #975: without 126 a negotiated, unseeded delivery is not named, as before.
#[test]
fn without_many_pane_an_unseeded_delivery_is_not_named() {
    let (mut c, observed, response, _peer) = fixture();
    c.session.push_negotiated("left", GENERATION, TOKEN);
    c.session.push_negotiated("right", GENERATION, UNSEEDED);
    c.session.push_control(two_windows(1));
    c.poll(1).unwrap();
    let first = frames(&observed, &response);
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!(first[0]["visibility"], "hidden");
    assert_eq!(first[0]["deliveryNonce"], TOKEN);
}

/// #975: the panes most recently on screen stay warm, at most four.
#[test]
fn the_four_panes_most_recently_on_screen_stay_warm() {
    let mut visibility = Visibility::new(true);
    let mut warm = BTreeSet::new();
    for index in 0..6 {
        let pane = format!("p{index}");
        warm = visibility.warm(&BTreeSet::from([pane.as_str()]));
    }
    assert_eq!(
        warm,
        BTreeSet::from(["p1", "p2", "p3", "p4"].map(str::to_owned))
    );
    // Shown again, p1 leaves the warm set while on screen; p0 stays out.
    let warm = visibility.warm(&BTreeSet::from(["p1"]));
    assert_eq!(
        warm,
        BTreeSet::from(["p2", "p3", "p4", "p5"].map(str::to_owned))
    );
    assert_eq!(MAX_WARM_PANES, 4);
}
