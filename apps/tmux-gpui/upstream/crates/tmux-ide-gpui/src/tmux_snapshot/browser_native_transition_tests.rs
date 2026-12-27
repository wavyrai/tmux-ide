#![allow(clippy::unwrap_used)]
use super::*;
use herdr_client::protocol::CellData;
fn live() -> State {
    State {
        request: 4,
        surface: Surface::Workspace,
        input_ready: true,
        selected_session: Some("session".into()),
        selected_pane: Some("old".into()),
        resize_token: Some("not-retainable".into()),
        frame: Some(DisplayFrame::Native(Arc::new(NativeFrame {
            width: 1,
            height: 1,
            cursor: None,
            rows: vec![Arc::from([CellData {
                symbol: "x".into(),
                fg: 0,
                bg: 0,
                modifier: 0,
                skip: false,
                hyperlink: None,
            }])],
            resting: Vec::new(),
        }))),
        ..State::default()
    }
}
fn opening(request: u64) -> State {
    State {
        request,
        surface: Surface::Workspace,
        selected_session: Some("session".into()),
        status: "Opening terminal".into(),
        ..State::default()
    }
}
#[test]
fn handoff_retains_pixels_without_authority_then_replaces_atomically() {
    let mut t = Transition::default();
    let old = live();
    t.begin(&old, 5, Some("new"), 0);
    let pending = opening(5);
    let shown = t.publication(&pending, true, 10);
    assert!(shown.frame.is_some());
    assert!(shown.retained_preview);
    assert!(!shown.input_ready);
    assert!(shown.resize_token.is_none());
    assert!(shown.input_targets.is_empty());
    assert!(shown.pane_actions.is_none());
    assert_eq!(shown.selected_pane.as_deref(), Some("old"));
    assert!(pending.frame.is_none());
    let mut fresh = live();
    fresh.request = 5;
    fresh.selected_pane = Some("new".into());
    let shown = t.publication(&fresh, true, 20);
    assert!(!shown.retained_preview);
    assert_eq!(shown.selected_pane.as_deref(), Some("new"));
    assert!(t.0.is_none());
}
#[test]
fn preview_expires_and_never_crosses_session_presence_or_request() {
    for case in 0..5 {
        let mut t = Transition::default();
        t.begin(&live(), 5, Some("new"), 0);
        let mut pending = opening(5);
        match case {
            0 => pending.request = 6,
            1 => pending.presence_revision = 1,
            2 => pending.selected_session = Some("elsewhere".into()),
            _ => {}
        }
        let shown = t.publication(&pending, case != 3, if case == 4 { 2000 } else { 10 });
        assert!(shown.frame.is_none());
        assert!(t.0.is_none());
    }
}
#[test]
fn failures_are_not_hidden_by_retained_pixels() {
    let mut t = Transition::default();
    t.begin(&live(), 5, Some("new"), 0);
    let mut failed = opening(5);
    failed.status = "Connection unavailable".into();
    let shown = t.publication(&failed, true, 20);
    assert!(shown.frame.is_none());
    assert_eq!(shown.status, failed.status);
}
/// A window whose focus was ever told (revision 1 and up), as every real one:
/// the new stream reports revision 0 until its own focus frame is answered.
/// The old window stays up until the new one is there.
#[test]
fn the_old_window_stays_up_while_the_new_stream_connects() {
    let mut t = Transition::default();
    let mut old = live();
    old.presence_revision = 3;
    t.begin(&old, 5, Some("new"), 0);
    let mut connecting = opening(5);
    connecting.status = "Connecting terminal".into();
    connecting.selected_pane = Some("new".into());
    assert_eq!(connecting.presence_revision, 0);
    for now in [50, 1999] {
        let shown = t.publication(&connecting, true, now);
        assert!(shown.retained_preview && shown.frame.is_some());
        assert_eq!(shown.switching_to.as_deref(), Some("new"));
        assert_eq!(shown.presence_revision, 3);
        assert!(!shown.input_ready && shown.input_targets.is_empty());
    }
    // A stream that never comes is not hidden for longer than before.
    let shown = t.publication(&connecting, true, 2000);
    assert!(shown.frame.is_none() && !shown.retained_preview);
    assert_eq!(shown.status, "Connecting terminal");
}
/// Once a failure was shown, the retry's own "Connecting terminal" does not
/// bring the old window back over it.
#[test]
fn a_retry_after_a_failure_does_not_bring_the_old_window_back() {
    let mut t = Transition::default();
    t.begin(&live(), 5, Some("new"), 0);
    let mut failed = opening(5);
    failed.status = "Connection unavailable".into();
    assert!(t.publication(&failed, true, 20).frame.is_none());
    let mut retry = opening(5);
    retry.status = "Connecting terminal".into();
    assert!(t.publication(&retry, true, 40).frame.is_none());
}
/// Panes of two other windows chosen in a row: the old window stays up, for
/// the last one only, and no longer than one choice may take.
#[test]
fn fast_choices_keep_the_old_window_and_end_on_the_last() {
    let mut t = Transition::default();
    t.begin(&live(), 5, Some("second"), 0);
    let shown = t.publication(&opening(5), true, 10);
    assert_eq!(shown.switching_to.as_deref(), Some("second"));
    t.begin(&opening(5), 6, Some("third"), 100);
    // The second one's answer, late.
    let shown = t.publication(&opening(5), true, 110);
    assert!(shown.retained_preview && shown.request == 6);
    assert_eq!(shown.switching_to.as_deref(), Some("third"));
    let mut third = live();
    third.request = 6;
    third.selected_pane = Some("third".into());
    let shown = t.publication(&third, true, 300);
    assert_eq!(shown.selected_pane.as_deref(), Some("third"));
    assert!(shown.switching_to.is_none() && !shown.retained_preview);
    // The bound counts from the last choice.
    let mut t = Transition::default();
    t.begin(&live(), 5, Some("second"), 0);
    t.begin(&opening(5), 6, Some("third"), 100);
    assert!(t.publication(&opening(6), true, 2099).retained_preview);
    assert!(t.publication(&opening(6), true, 2100).frame.is_none());
}
/// The real sequence after a split: the worker records the outcome, revokes
/// the stream and publishes. That publication is this preview, and it must
/// carry the outcome to the view (review of #361, round 2).
#[test]
fn the_preview_carries_the_split_outcome() {
    let mut t = Transition::default();
    t.begin(&live(), 5, Some("new"), 0);
    let mut pending = opening(5);
    pending.pane_split = Some(crate::tmux_snapshot::browser::PaneSplit {
        nonce: uuid::Uuid::new_v4(),
        created: Some("pane.new".into()),
    });
    let shown = t.publication(&pending, true, 10);
    assert!(shown.retained_preview, "the preview is what the view sees");
    assert!(shown.pane_split == pending.pane_split);
}
/// The second loss path (review of #361, round 3): after the preview that
/// carries the outcome, Local's open() publishes its own state and the worker
/// adopts it. For the same request the outcome survives, so the next
/// publication carries it again; for another request it is gone.
#[test]
fn the_split_outcome_survives_the_catalog_state_for_the_same_request() {
    let split = Some(crate::tmux_snapshot::browser::PaneSplit {
        nonce: uuid::Uuid::new_v4(),
        created: Some("pane.new".into()),
    });
    // The worker: the split completed, the stream was revoked, the preview
    // published the outcome.
    let mut t = Transition::default();
    let mut state = live();
    t.begin(&state, 4, None, 0);
    state.frame = None;
    state.status = "Opening terminal".into();
    state.pane_split = split.clone();
    assert!(t.publication(&state, true, 10).pane_split == split);
    // Local's open() for the same request: "Opening terminal", no outcome.
    adopt(&mut state, opening(4));
    let shown = t.publication(&state, true, 20);
    assert!(shown.retained_preview);
    assert!(
        shown.pane_split == split,
        "the latest publication still carries it"
    );
    // A later, unrelated request never inherits it.
    adopt(&mut state, opening(5));
    assert!(state.pane_split.is_none());
}

/// `live` at `cols` by `rows`, as `request`, with panes in two windows.
fn sized(request: u64, pane: &str, cols: u16, rows: u16) -> State {
    let mut state = live();
    state.request = request;
    state.selected_pane = Some(pane.into());
    state.status = "Connected".into();
    state.panes = serde_json::from_value(serde_json::json!([
        {"id":"old","label":"Old","windowId":"window.one"},
        {"id":"new","label":"New","windowId":"window.two"},
        {"id":"third","label":"Third","windowId":"window.three"},
    ]))
    .unwrap();
    state.input_targets = vec![crate::tmux_snapshot::pending_input::Target {
        id: pane.into(),
        token: "a".repeat(64),
    }];
    if let Some(DisplayFrame::Native(frame)) = &mut state.frame {
        let frame = Arc::get_mut(frame).unwrap();
        (frame.width, frame.height) = (cols, rows);
    }
    state
}
fn shown_size(state: &State) -> Option<(u16, u16)> {
    let frame = state.frame.as_ref()?;
    Some((frame.view().width(), frame.view().height()))
}
/// An app that fits windows to 80 by 24, whose window `old` is up at that
/// size while `new` is opened as request 5.
fn switching() -> Transition {
    let mut t = Transition::default();
    t.fitted(80, 24);
    t.begin(&sized(4, "old", 80, 24), 5, Some("new"), 0);
    assert!(t.publication(&opening(5), true, 10).retained_preview);
    t
}

/// #1022: tmux had the window at another size. The old window stays until
/// the new one has the size the app asked for: one change on screen.
#[test]
fn a_window_at_another_size_stays_hidden_until_it_is_fitted() {
    let mut t = switching();
    // Its first frame, before it takes input: nothing to ask for yet.
    let mut early = sized(5, "new", 120, 40);
    early.input_ready = false;
    let shown = t.publication(&early, true, 100);
    assert_eq!(shown_size(&shown), Some((80, 24)));
    assert!(shown.retained_preview && shown.fitting.is_none());
    assert!(!t.wants_fit(&early));
    let ready = sized(5, "new", 120, 40);
    let shown = t.publication(&ready, true, 110);
    assert_eq!(shown_size(&shown), Some((80, 24)));
    assert!(shown.retained_preview && !shown.input_ready);
    assert!(shown.input_targets.is_empty() && shown.resize_token.is_none());
    assert_eq!(shown.selected_pane.as_deref(), Some("old"));
    assert_eq!(shown.fitting.as_deref(), Some("new"));
    assert!(
        t.wants_fit(&ready),
        "the hidden window is asked for its size"
    );
    assert!(!t.wants_fit(&ready), "once");
    let shown = t.publication(&sized(5, "new", 80, 24), true, 200);
    assert_eq!(shown_size(&shown), Some((80, 24)));
    assert!(!shown.retained_preview && shown.input_ready && shown.fitting.is_none());
    assert_eq!(shown.selected_pane.as_deref(), Some("new"));
}
/// A size that does not come is not waited for: the window shows as it is,
/// and the next visit does not wait at all, until the app asks for another.
#[test]
fn a_window_that_cannot_be_fitted_shows_after_a_moment_and_then_at_once() {
    let mut t = switching();
    let stuck = sized(5, "new", 120, 40);
    assert!(t.publication(&stuck, true, 100).retained_preview);
    assert!(!t.expire(699));
    assert!(t.publication(&stuck, true, 699).retained_preview);
    assert!(t.expire(700), "the loop publishes when the wait is over");
    let shown = t.publication(&stuck, true, 700);
    assert!(!shown.retained_preview && shown.input_ready);
    assert_eq!(shown_size(&shown), Some((120, 40)));
    let again = |t: &mut Transition, size: (u16, u16)| {
        t.begin(&sized(5, "old", size.0, size.1), 6, Some("new"), 1000);
        assert!(t.publication(&opening(6), true, 1010).retained_preview);
        t.publication(&sized(6, "new", 120, 40), true, 1020)
            .retained_preview
    };
    assert!(!again(&mut t, (80, 24)));
    t.fitted(80, 24);
    assert!(
        !again(&mut t, (80, 24)),
        "the same size again changes nothing"
    );
    t.fitted(90, 30);
    assert!(again(&mut t, (90, 30)));
}
/// The wait never outlasts the time the old window may stay up.
#[test]
fn the_wait_for_a_size_ends_with_the_old_windows_time() {
    let mut t = switching();
    let stuck = sized(5, "new", 120, 40);
    assert!(t.publication(&stuck, true, 1900).retained_preview);
    assert!(t.publication(&stuck, true, 1999).retained_preview);
    assert!(!t.publication(&stuck, true, 2000).retained_preview);
}
/// Nothing to wait for: the window has the size already (a return), the old
/// one did not have the app's size either, or no size was ever asked for.
#[test]
fn a_window_that_need_not_change_size_shows_at_once() {
    let first = |t: &mut Transition, old: (u16, u16), new: (u16, u16)| {
        t.begin(&sized(4, "old", old.0, old.1), 5, Some("new"), 0);
        assert!(t.publication(&opening(5), true, 10).retained_preview);
        let shown = t.publication(&sized(5, "new", new.0, new.1), true, 20);
        assert_eq!(shown_size(&shown), Some(new));
        !shown.retained_preview && !t.wants_fit(&sized(5, "new", new.0, new.1))
    };
    let mut fitted = Transition::default();
    fitted.fitted(80, 24);
    assert!(first(&mut fitted, (80, 24), (80, 24)));
    let mut elsewhere = Transition::default();
    elsewhere.fitted(80, 24);
    assert!(first(&mut elsewhere, (100, 30), (120, 40)));
    assert!(first(&mut Transition::default(), (80, 24), (120, 40)));
    // A re-issue of the same window names no other pane to wait for.
    let mut t = Transition::default();
    t.fitted(80, 24);
    t.begin(&sized(4, "old", 80, 24), 5, None, 0);
    assert!(t.publication(&opening(5), true, 10).retained_preview);
    assert!(
        !t.publication(&sized(5, "old", 120, 40), true, 20)
            .retained_preview
    );
    // A chat's or a reader's keys are its own, never held for its program.
    for chat in [true, false] {
        let mut t = switching();
        let mut state = sized(5, "new", 120, 40);
        if chat {
            let badge = serde_json::json!({"chatId":"chat_one","harness":"claude-code"});
            let badge = serde_json::from_value(badge).unwrap();
            state.chat_panes.insert("new".into(), badge);
        } else {
            state.reader_panes.insert("new".into(), "notes.md".into());
        }
        assert!(!t.publication(&state, true, 100).retained_preview);
    }
}
/// Only the chosen window's live frame is waited for, and only then is its
/// size asked for.
#[test]
fn a_frame_of_something_else_is_not_waited_for() {
    let live_frame = sized(5, "new", 120, 40);
    let mut t = switching();
    assert!(!t.wants_fit(&live_frame), "nothing is hidden yet");
    let mut earlier = sized(4, "new", 120, 40);
    earlier.input_ready = false;
    assert_eq!(
        shown_size(&t.publication(&earlier, true, 20)),
        Some((120, 40))
    );
    let mut t = switching();
    let mut history = sized(5, "new", 120, 40);
    history.retained_preview = true;
    history.input_ready = false;
    assert_eq!(
        shown_size(&t.publication(&history, true, 20)),
        Some((120, 40))
    );
    let mut opened = opening(5);
    opened.input_ready = true;
    opened.selected_pane = Some("new".into());
    let shown = switching().publication(&opened, true, 20);
    assert!(shown.retained_preview && shown.fitting.is_none());
}
/// While the size is awaited, whatever else happens shows as before.
#[test]
fn a_wait_for_a_size_hides_nothing_else() {
    let stuck = sized(5, "new", 120, 40);
    // The stream failed.
    let mut t = switching();
    assert!(t.publication(&stuck, true, 100).retained_preview);
    let mut failed = opening(5);
    failed.status = "Connection unavailable".into();
    let shown = t.publication(&failed, true, 110);
    assert!(shown.frame.is_none() && shown.status == failed.status);
    // The window left, or another session came up.
    let mut t = switching();
    assert!(t.publication(&stuck, true, 100).retained_preview);
    assert!(!t.publication(&stuck, false, 110).retained_preview);
    let mut t = switching();
    let mut other = sized(5, "new", 120, 40);
    other.selected_session = Some("elsewhere".into());
    assert!(!t.publication(&other, true, 110).retained_preview);
    // A third window is chosen: the one never shown is not brought up for it.
    let mut t = switching();
    assert!(t.publication(&stuck, true, 100).retained_preview);
    assert!(t.wants_fit(&stuck));
    t.begin(&stuck, 6, Some("third"), 120);
    let shown = t.publication(&opening(6), true, 130);
    assert!(shown.retained_preview);
    assert_eq!(shown_size(&shown), Some((80, 24)));
    assert_eq!(shown.selected_pane.as_deref(), Some("old"));
    assert_eq!(shown.switching_to.as_deref(), Some("third"));
    let third = sized(6, "third", 100, 30);
    assert!(
        t.publication(&third, true, 750).retained_preview,
        "its own wait"
    );
    assert!(t.wants_fit(&third), "and its own size");
}
