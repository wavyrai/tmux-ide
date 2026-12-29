#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_snapshot::browser::{RenamePhase, SessionRename};

fn live(request: u64) -> State {
    State {
        surface: Surface::Workspace,
        request,
        selected_session: Some("$1".into()),
        selected_pane: Some("%2".into()),
        input_ready: true,
        frame: Some(DisplayFrame::Native(Arc::new(NativeFrame {
            rows: Vec::new(),
            width: 80,
            height: 24,
            cursor: None,
            resting: Vec::new(),
        }))),
        ..State::default()
    }
}
/// The catalog's state while it reconnects: no live frame for the same request.
fn reconnecting(request: u64, attempt: u32) -> State {
    State {
        request,
        reconnect_attempt: Some(attempt),
        status: "Connection lost. Reconnecting…".into(),
        ..State::default()
    }
}

#[test]
fn a_dropped_stream_keeps_its_last_frame_read_only_with_the_attempt() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    assert!(hold.active());
    let shown = hold.publication(&reconnecting(7, 3));
    assert!(shown.frame.is_some());
    assert!(shown.retained_preview);
    assert!(!shown.input_ready);
    assert_eq!(shown.surface, Surface::Workspace);
    assert_eq!(shown.selected_session.as_deref(), Some("$1"));
    assert_eq!(shown.reconnect_attempt, Some(3));
    assert_eq!(shown.status, "Reconnecting… attempt 3");
    // The held copy hides the stale cursor and is not the live frame itself.
    let Some(DisplayFrame::Native(frame)) = &shown.frame else {
        panic!("expected the held native frame");
    };
    assert!(frame.cursor.is_none());
}

/// A rename lets go of the session, so its answer comes while the last frame
/// is held: the name field must not wait for the stream.
#[test]
fn the_answer_to_a_rename_reaches_a_held_window() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    let answer = SessionRename {
        id: "one".into(),
        name: "release".into(),
        phase: RenamePhase::Done,
    };
    let shown = hold.publication(&State {
        session_rename: Some(answer.clone()),
        ..reconnecting(7, 1)
    });
    assert!(shown.retained_preview);
    assert_eq!(shown.session_rename, Some(answer));
}

#[test]
fn navigation_a_give_up_or_a_ready_live_frame_ends_the_hold() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    assert!(hold.publication(&reconnecting(8, 1)).frame.is_none());
    assert!(!hold.active());

    hold.begin(&live(7), false);
    let gave_up = State {
        home_phase: HomePhase::Unavailable,
        ..reconnecting(7, 4)
    };
    assert!(hold.publication(&gave_up).frame.is_none());
    assert!(!hold.active());

    hold.begin(&live(7), false);
    // A live frame not yet accepting input is shown, but the hold stays.
    let warming = State {
        input_ready: false,
        ..live(7)
    };
    assert!(!hold.publication(&warming).retained_preview);
    assert!(hold.active());
    assert!(!hold.publication(&live(7)).retained_preview);
    assert!(!hold.active());
}

#[test]
fn nothing_is_held_from_a_preview_from_home_or_without_a_frame() {
    for state in [
        State {
            retained_preview: true,
            ..live(7)
        },
        State {
            surface: Surface::Home,
            ..live(7)
        },
        State {
            frame: None,
            ..live(7)
        },
    ] {
        let mut hold = Hold::default();
        hold.begin(&state, false);
        assert!(!hold.active());
        assert!(hold.publication(&reconnecting(7, 1)).frame.is_none());
    }
}

#[test]
fn the_attempt_count_never_runs_backwards() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    assert_eq!(
        hold.publication(&reconnecting(7, 4)).reconnect_attempt,
        Some(4)
    );
    // Rediscovery's Home publication carries no recovery yet.
    let home = State {
        reconnect_attempt: None,
        ..reconnecting(7, 1)
    };
    let shown = hold.publication(&home);
    assert_eq!(shown.reconnect_attempt, Some(4));
    assert_eq!(shown.status, "Reconnecting… attempt 4");
}

/// A catalog publication can replace the transport's state, frame included, in the
/// same turn the stream fails. The hold then uses the last frame the UI was shown.
#[test]
fn a_frame_wiped_by_a_catalog_publication_is_still_held() {
    let mut hold = Hold::default();
    hold.observe(&live(7));
    let wiped = State {
        frame: None,
        ..live(7)
    };
    hold.begin(&wiped, false);
    assert!(hold.active());
    assert!(hold.publication(&reconnecting(7, 1)).frame.is_some());
    // Never another request's frame.
    let mut hold = Hold::default();
    hold.observe(&live(6));
    hold.begin(&wiped, false);
    assert!(!hold.active());
    // Never a frame the UI was shown as a held copy.
    let mut hold = Hold::default();
    hold.observe(&State {
        retained_preview: true,
        ..live(7)
    });
    hold.begin(&wiped, false);
    assert!(!hold.active());
}

/// Keys in flight when the stream dropped are never replayed; the held status
/// says so, so the user retypes them instead of losing them silently.
#[test]
fn keys_lost_with_the_stream_are_reported_while_reconnecting() {
    let mut hold = Hold::default();
    hold.begin(&live(7), true);
    let shown = hold.publication(&reconnecting(7, 2));
    assert_eq!(
        shown.status,
        format!("Reconnecting… attempt 2 — {LOST_INPUT}")
    );
    // The view reads this to refuse, not hold, what is typed after them.
    assert!(shown.reconnect_keys_lost);
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    let shown = hold.publication(&reconnecting(7, 2));
    assert_eq!(shown.status, "Reconnecting… attempt 2");
    assert!(!shown.reconnect_keys_lost);
}

/// The legacy pipe catalog never ends a hold (it recovers on its own and
/// publishes no reconnect attempt), so its transport holds no frames: a lost
/// stream clears the frame as before #702.
#[test]
fn a_disabled_hold_never_holds_a_frame() {
    let mut hold = Hold::new(false);
    hold.observe(&live(7));
    hold.begin(&live(7), true);
    assert!(!hold.active(), "the legacy pipe held a frame");
    let shown = hold.publication(&reconnecting(7, 1));
    assert!(shown.frame.is_none(), "a disabled hold published a frame");
}

/// The session ended while it was held: the catalog loads Home again under the
/// same request, with a notice. The held frame must not cover that Home.
#[test]
fn an_ended_session_ends_the_hold() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    // Home loading for the same request: still held.
    let loading = State {
        request: 7,
        ..State::default()
    };
    assert!(hold.publication(&loading).frame.is_some());
    let ended = State {
        request: 7,
        home_notice: Some("“work” ended: its tmux session is no longer running.".into()),
        ..State::default()
    };
    let shown = hold.publication(&ended);
    assert!(shown.frame.is_none());
    assert_eq!(shown.surface, Surface::Home);
    assert!(shown.home_notice.is_some());
    assert!(!hold.active());
}

/// Review of 9c0da9fe, finding 2: a later stream of the same recovery that
/// fails with no key in flight must not forget the keys the first one lost.
#[test]
fn keys_lost_stay_lost_through_later_failures_of_the_same_recovery() {
    let mut hold = Hold::default();
    hold.observe(&live(7));
    hold.begin(&live(7), true);
    let wiped = State {
        frame: None,
        input_ready: false,
        ..live(7)
    };
    hold.begin(&wiped, false);
    assert!(hold.publication(&reconnecting(7, 2)).reconnect_keys_lost);
    // A stream that takes input ends the hold; the next drop starts clean.
    hold.publication(&live(7));
    hold.observe(&live(7));
    hold.begin(&live(7), false);
    assert!(!hold.publication(&reconnecting(7, 1)).reconnect_keys_lost);
}

/// Finding 3: two streams that fail before their first frame (two ready
/// timeouts on a loaded machine) left nothing held on the third failure: a
/// blank pane and the click latch.
#[test]
fn every_failure_of_one_recovery_keeps_the_frame() {
    let mut hold = Hold::default();
    hold.observe(&live(7));
    hold.begin(&live(7), false);
    let wiped = State {
        frame: None,
        input_ready: false,
        ..live(7)
    };
    for failure in 2..=6 {
        hold.begin(&wiped, false);
        assert!(hold.active(), "failure {failure} lost the frame");
        assert!(hold.publication(&reconnecting(7, failure)).frame.is_some());
    }
    // Another request's failure does not inherit this frame.
    hold.begin(
        &State {
            request: 8,
            ..wiped
        },
        false,
    );
    assert!(!hold.active());
}

/// Finding 1: a key dropped during the hold marks it, once.
#[test]
fn a_key_dropped_during_the_hold_is_reported_from_then_on() {
    let mut hold = Hold::default();
    assert!(!hold.keys_lost(), "nothing is held");
    hold.begin(&live(7), false);
    assert!(!hold.publication(&reconnecting(7, 1)).reconnect_keys_lost);
    assert!(hold.keys_lost());
    assert!(!hold.keys_lost(), "reported as news twice");
    let shown = hold.publication(&reconnecting(7, 1));
    assert!(shown.reconnect_keys_lost);
    assert!(shown.status.ends_with(LOST_INPUT));
}

/// #872: the daemon's hold of a pane reaches the view through the held
/// frame's publication, and goes when the catalog drops it.
#[test]
fn the_held_frame_carries_the_daemon_s_hold_of_a_pane() {
    let mut hold = Hold::default();
    hold.begin(&live(7), false);
    let pane_held = crate::tmux_snapshot::browser::PaneHeld {
        since: std::time::Instant::now(),
        retry_in: std::time::Duration::from_secs(12),
        too_large: true,
    };
    let state = State {
        pane_held: Some(pane_held),
        ..reconnecting(7, 2)
    };
    let shown = hold.publication(&state);
    assert!(shown.frame.is_some());
    assert_eq!(shown.pane_held, Some(pane_held));
    // The status says the session cannot open, not an attempt count.
    assert_eq!(shown.status, "Can't open this session");
    let unheld = hold.publication(&reconnecting(7, 3));
    assert_eq!(unheld.pane_held, None);
    assert_eq!(unheld.status, "Reconnecting… attempt 3");
    // Keys lost before the drop are still said, after the hold's words.
    let mut lost = Hold::default();
    lost.begin(&live(7), true);
    let shown = lost.publication(&state);
    assert_eq!(
        shown.status,
        format!("Can't open this session — {LOST_INPUT}")
    );
}

/// #875: "keys not sent" carried past a lost stream is taken once, by the
/// next stream of its session; the hold ending (another request, a live
/// frame with input) keeps it, navigation drops it, and so does a stream of
/// another session.
#[test]
fn keys_not_sent_is_carried_once_and_dropped_by_navigation() {
    let mut hold = Hold::default();
    assert!(hold.take_keys_not_sent("s").is_none());
    hold.begin(&live(7), false);
    hold.carry_keys_not_sent("s", "n");
    let _ = hold.publication(&live(8));
    assert!(!hold.active(), "another request ends the hold");
    assert!(
        hold.take_keys_not_sent("s").is_some(),
        "the next stream says it"
    );
    assert!(hold.take_keys_not_sent("s").is_none(), "said twice");
    hold.begin(&live(7), false);
    hold.carry_keys_not_sent("s", "n");
    let _ = hold.publication(&live(7));
    assert!(!hold.active(), "a live frame with input ends the hold");
    assert!(
        hold.take_keys_not_sent("s").is_some(),
        "dropped with the hold"
    );
    hold.carry_keys_not_sent("s", "n");
    hold.clear();
    assert!(
        hold.take_keys_not_sent("s").is_none(),
        "kept past navigation"
    );
    hold.carry_keys_not_sent("s", "n");
    assert!(
        hold.take_keys_not_sent("other").is_none(),
        "shown on another session"
    );
    assert!(
        hold.take_keys_not_sent("s").is_none(),
        "kept past another session"
    );
}
