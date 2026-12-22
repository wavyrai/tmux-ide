//! #806: keys typed after choosing a pane of another window, in a session
//! streamed one window at a time, reach that pane once its window's stream
//! is up; never the old window, and never a guess.
use super::*;
use crate::tmux_snapshot::pending_input::Target;

const OLD: &str = "pane-a";
const FAR: &str = "pane-far";
const OTHER: &str = "pane-other";

fn choice(id: &str, window: &str) -> browser::Choice {
    browser::Choice {
        pane_count: None,
        id: id.into(),
        label: id.into(),
        window_id: Some(window.into()),
        window_label: None,
        largest_window: None,
        browser_icon: None,
        display_name_source: None,
    }
}
fn ready(view: &mut SnapshotView, window_stream: bool) {
    view.browser_state.request = view.browser_request;
    view.browser_state.input_ready = true;
    view.browser_state.presence_revision = 1;
    view.browser_state.surface = browser::Surface::Workspace;
    view.browser_state.selected_session = Some("session".into());
    view.browser_state.selected_pane = Some(OLD.into());
    view.browser_state.window_stream = window_stream;
    view.browser_state.frame = view.frame.clone();
    view.browser_state.copy_region = Some(region(OLD));
    view.browser_state.panes = vec![
        choice(OLD, "window.one"),
        choice(FAR, "window.two"),
        choice(OTHER, "window.two"),
    ];
    view.browser_state.input_targets = vec![Target {
        id: OLD.into(),
        token: "a".repeat(64),
    }];
}
fn region(id: &str) -> crate::tmux_snapshot::copy::Region {
    crate::tmux_snapshot::copy::Region {
        id: id.into(),
        left: 0,
        top: 0,
        width: 1,
        height: 1,
        wrapped: vec![false],
    }
}
/// The new window's stream, up on `selected`.
fn switched(view: &SnapshotView, selected: &str) -> browser::State {
    let mut state = view.browser_state.clone();
    state.request = view.browser_request;
    state.input_ready = true;
    state.retained_preview = false;
    state.selected_pane = Some(selected.into());
    state.copy_region = Some(region(selected));
    state.regions = serde_json::from_str(&format!(
        r#"[{{"id":"{FAR}","left":0,"top":0,"width":1,"height":1}},{{"id":"{OTHER}","left":0,"top":0,"width":1,"height":1}}]"#
    ))
    .unwrap();
    state.input_targets = vec![
        Target {
            id: FAR.into(),
            token: "b".repeat(64),
        },
        Target {
            id: OTHER.into(),
            token: "c".repeat(64),
        },
    ];
    state
}
fn sent(receiver: &mpsc::Receiver<browser::Command>) -> Vec<(String, Option<String>)> {
    receiver
        .try_iter()
        .filter_map(|command| match command {
            browser::Command::Input {
                id, input_target, ..
            } => Some((id, input_target)),
            _ => None,
        })
        .collect()
}

#[gpui::test]
fn keys_typed_during_a_window_switch_reach_the_chosen_pane(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, true);
            view.select(Selection::Pane(FAR.into()), window, cx);
            assert!(matches!(
                receiver.try_recv().unwrap(),
                browser::Command::Pane { .. }
            ));
            assert!(view.pending_input.is_some(), "the switch must hold keys");
            view.replace_text_in_range(None, "one", window, cx);
            view.replace_text_in_range(None, "two", window, cx);
            assert!(sent(&receiver).is_empty(), "nothing reaches the old window");
            assert!(!view.input_interrupted);
            let state = switched(view, FAR);
            view.apply_browser_state(Some(state), cx);
            let token = Some("b".repeat(64));
            assert_eq!(
                sent(&receiver),
                vec![(FAR.into(), token.clone()), (FAR.into(), token)]
            );
            assert!(!view.input_interrupted);
        })
    });
}

/// Any doubt drops the held keys with the latch.
#[gpui::test]
fn keys_held_for_a_window_switch_are_dropped_when_in_doubt(cx: &mut TestAppContext) {
    for case in [
        "other-pane",
        "no-target",
        "timed-out",
        "other-session",
        "navigated",
    ] {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        receiver.try_iter().for_each(drop);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                ready(view, true);
                view.select(Selection::Pane(FAR.into()), window, cx);
                receiver.try_iter().for_each(drop);
                view.replace_text_in_range(None, "held", window, cx);
                let mut state = switched(view, if case == "other-pane" { OTHER } else { FAR });
                match case {
                    "no-target" => state.input_targets.retain(|t| t.id != FAR),
                    "timed-out" => view.age_pending_input(),
                    "other-session" => state.selected_session = Some("elsewhere".into()),
                    "navigated" => {
                        view.browser_request += 1;
                        state.request = view.browser_request;
                    }
                    _ => {}
                }
                view.apply_browser_state(Some(state), cx);
                // A target that never binds gives up at the deadline.
                view.age_pending_input();
                let state = view.browser_state.clone();
                view.apply_browser_state(Some(state), cx);
                view.replace_text_in_range(None, "next", window, cx);
                assert!(sent(&receiver).is_empty(), "{case}");
                assert!(view.input_interrupted, "{case}");
            })
        });
    }
}

/// A session streamed whole switches windows inside its stream: no hold.
#[gpui::test]
fn a_whole_session_stream_starts_no_switch_hold(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, false);
            view.select(Selection::Pane(FAR.into()), window, cx);
            assert!(view.pending_input.is_none());
        })
    });
}

/// The new stream up on another pane drops the held keys at once, without
/// waiting for the deadline: they must not reach that pane either.
#[gpui::test]
fn a_switch_that_lands_on_another_pane_latches_at_once(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, true);
            view.select(Selection::Pane(FAR.into()), window, cx);
            receiver.try_iter().for_each(drop);
            view.replace_text_in_range(None, "held", window, cx);
            let state = switched(view, OTHER);
            view.apply_browser_state(Some(state), cx);
            assert!(sent(&receiver).is_empty());
            assert!(view.input_interrupted);
            assert!(view.pending_input.is_none());
        })
    });
}

/// REVIEW: the worker publishes the "Switching window…" preview (retained,
/// no input) between the click and the new stream. Keys typed while it shows
/// must be held for the chosen pane too, with the ones typed before it.
#[gpui::test]
fn review_keys_typed_while_the_switch_preview_shows_reach_the_chosen_pane(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, true);
            view.select(Selection::Pane(FAR.into()), window, cx);
            receiver.try_iter().for_each(drop);
            view.replace_text_in_range(None, "one", window, cx);
            let mut preview = view.browser_state.clone();
            preview.request = view.browser_request;
            preview.retained_preview = true;
            preview.input_ready = false;
            preview.input_targets.clear();
            preview.status = "Switching window…".into();
            view.apply_browser_state(Some(preview), cx);
            view.replace_text_in_range(None, "two", window, cx);
            assert!(
                !view.input_interrupted,
                "a key during the preview was refused"
            );
            let state = switched(view, FAR);
            view.apply_browser_state(Some(state), cx);
            let token = Some("b".repeat(64));
            assert_eq!(
                sent(&receiver),
                vec![(FAR.into(), token.clone()), (FAR.into(), token)]
            );
        })
    });
}

/// A frame of the app's own terminal loop, the only kind that is kept up.
fn native_frame() -> crate::tmux_snapshot::display_frame::DisplayFrame {
    let cell = herdr_client::protocol::CellData {
        symbol: "x".into(),
        fg: 0,
        bg: 0,
        modifier: 0,
        skip: false,
        hyperlink: None,
    };
    crate::tmux_snapshot::display_frame::DisplayFrame::Native(Arc::new(
        crate::terminal_painter::NativeFrame {
            width: 1,
            height: 1,
            cursor: None,
            rows: vec![Arc::from([cell])],
        },
    ))
}

/// The panes the sidebar shows as selected.
fn selected_rows(view: &SnapshotView) -> Vec<String> {
    sidebar::rows(&view.browser_state)
        .into_iter()
        .filter(|row| row.selected)
        .filter_map(|row| row.pane)
        .collect()
}

/// The old window stays up until the chosen one's stream is there. Meanwhile
/// the chosen pane shows as selected from the click on, nothing typed or
/// clicked reaches the old window's pane, and a second choice wins.
#[gpui::test]
fn the_old_window_stays_up_read_only_with_the_chosen_pane_selected(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.frame = Some(native_frame());
            ready(view, false);
            view.browser_state
                .panes
                .push(choice("pane-third", "window.three"));
            view.browser_state.sessions = vec![choice("session", "")];
            for id in [FAR, "pane-third"] {
                view.select(Selection::Pane(id.into()), window, cx);
                let commands: Vec<_> = receiver.try_iter().collect();
                assert!(
                    matches!(commands.as_slice(), [browser::Command::Pane { id: sent, .. }] if sent == id)
                );
                assert_eq!(selected_rows(view), [id]);
                // What the terminal loop publishes while the stream connects.
                let mut state = view.browser_state.clone();
                state.request = view.browser_request;
                view.apply_browser_state(Some(state), cx);
                assert_eq!(selected_rows(view), [id]);
                assert!(view.browser_state.retained_preview && view.frame.is_some());
                assert_eq!(view.browser_state.selected_pane.as_deref(), Some(OLD));
                assert!(!view.terminal_input_ready());
                view.replace_text_in_range(None, "typed", window, cx);
                assert!(sent(&receiver).is_empty(), "typed into the old window");
            }
            let state = switched(view, "pane-third");
            view.apply_browser_state(
                Some(browser::State {
                    switching_to: None,
                    ..state
                }),
                cx,
            );
            assert_eq!(selected_rows(view), ["pane-third"]);
            assert!(sent(&receiver).is_empty(), "typed keys were sent later");
        })
    });
}

/// "Next window" twice in a row, the second while the old window is still up,
/// goes two windows on; "previous window" twice then comes back to the old one.
#[gpui::test]
fn next_window_goes_on_from_the_chosen_window(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, false);
            view.browser_state
                .panes
                .push(choice("pane-third", "window.three"));
            view.browser_state.sessions = vec![choice("session", "")];
            receiver.try_iter().for_each(drop);
            let mut chosen = Vec::new();
            for key in ["cmd-}", "cmd-}", "cmd-{", "cmd-{"] {
                view.browser_state.request = view.browser_request;
                view.terminal_focus.focus(window, cx);
                let event = KeyDownEvent {
                    keystroke: Keystroke::parse(key).unwrap(),
                    is_held: false,
                    prefer_character_input: false,
                    layout: Default::default(),
                };
                assert!(view.pane_shortcut_key(&event, window, cx));
                chosen.extend(receiver.try_iter().filter_map(|command| match command {
                    browser::Command::Pane { id, .. } => Some(id),
                    _ => None,
                }));
            }
            assert_eq!(chosen, [FAR, "pane-third", FAR, OLD]);
        })
    });
}

/// The old window still up while the new one's stream takes input and only
/// its size is awaited (#1022), as the terminal loop publishes it.
fn fitting(view: &SnapshotView, ready: bool) -> browser::State {
    let mut state = view.browser_state.clone();
    state.request = view.browser_request;
    state.retained_preview = true;
    state.input_ready = false;
    state.input_targets.clear();
    state.switching_to = Some(FAR.into());
    state.fitting = ready.then(|| FAR.into());
    state.status = "Switching window…".into();
    state
}
/// #1022: without the wait these keys went to the new window, so they still
/// do. A session streamed whole has no hold from the click on.
#[gpui::test]
fn keys_typed_while_a_window_is_fitted_reach_it(cx: &mut TestAppContext) {
    for ready_for_keys in [true, false] {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        receiver.try_iter().for_each(drop);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                ready(view, false);
                view.select(Selection::Pane(FAR.into()), window, cx);
                receiver.try_iter().for_each(drop);
                view.terminal_focus.focus(window, cx);
                let state = fitting(view, ready_for_keys);
                view.apply_browser_state(Some(state), cx);
                assert_eq!(view.fitting_hold(), ready_for_keys);
                view.terminal_key(&key("enter"), window, cx);
                assert!(sent(&receiver).is_empty(), "nothing reaches the old window");
                assert_eq!(view.input_interrupted, !ready_for_keys);
                // The same state again keeps the hold and its keys.
                let state = fitting(view, ready_for_keys);
                view.apply_browser_state(Some(state), cx);
                view.replace_text_in_range(None, "two", window, cx);
                let mut state = switched(view, FAR);
                state.fitting = None;
                view.apply_browser_state(Some(state), cx);
                let held = (FAR.to_owned(), Some("b".repeat(64)));
                assert_eq!(
                    sent(&receiver),
                    if ready_for_keys {
                        vec![held.clone(), held]
                    } else {
                        vec![]
                    }
                );
            })
        });
    }
}
/// A key refused earlier in the switch keeps later ones back: a command
/// never arrives without its start.
#[gpui::test]
fn a_key_refused_before_the_fit_is_not_followed_by_later_ones(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, false);
            view.select(Selection::Pane(FAR.into()), window, cx);
            receiver.try_iter().for_each(drop);
            view.input_interrupted = true;
            let state = fitting(view, true);
            view.apply_browser_state(Some(state), cx);
            assert!(!view.fitting_hold());
            // Nor is a key held for a window that is not kept back.
            view.input_interrupted = false;
            let mut state = fitting(view, true);
            state.retained_preview = false;
            view.apply_browser_state(Some(state), cx);
            assert!(view.pending_input.is_none());
            view.input_interrupted = true;
            view.replace_text_in_range(None, "tail", window, cx);
            let mut state = switched(view, FAR);
            state.fitting = None;
            view.apply_browser_state(Some(state), cx);
            assert!(sent(&receiver).is_empty());
        })
    });
}
/// #1022: choosing another pane of the window that is up says nothing.
#[gpui::test]
fn a_pane_of_the_shown_window_is_chosen_without_a_notice(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            ready(view, false);
            view.browser_state.status = "Connected".into();
            view.browser_state.regions = serde_json::from_str(&format!(
                r#"[{{"id":"{OLD}","left":0,"top":0,"width":1,"height":1}},{{"id":"{OTHER}","left":0,"top":0,"width":1,"height":1}}]"#
            ))
            .unwrap();
            view.select(Selection::Pane(OTHER.into()), window, cx);
            assert_eq!(view.browser_state.selected_pane.as_deref(), Some(OTHER));
            assert!(!crate::tmux_snapshot::status_presentation::visible(
                &view.status_line(),
                false,
                view.browser_state.input_ready,
            ));
            // Another window's pane, with no old window to keep up, still says so.
            view.select(Selection::Pane(FAR.into()), window, cx);
            assert_eq!(view.browser_state.status, "Loading selection");
        })
    });
}
