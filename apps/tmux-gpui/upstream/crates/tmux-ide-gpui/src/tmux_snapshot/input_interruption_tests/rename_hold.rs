//! #1156: Return on a session's new name gives the keyboard back to the pane.
//! The window then closes its stream, the daemon renames the session and the
//! stream comes back. What is typed meanwhile waits and goes to that pane once
//! and in order; what can't is counted in the pane.
use super::reconnect_hold::{PANE, back, dropped, live, sent, view_with};
use super::*;
use crate::tmux_snapshot::browser::{RenamePhase, SessionRename};
use crate::tmux_snapshot::session_edit::{Place, fleet_for_test};
use std::time::Duration;

/// Someone types in the window's session and gives a session another name.
fn renamed(
    view: &mut SnapshotView,
    shown: bool,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    let mut fleet = fleet_for_test();
    if shown {
        fleet.groups[0].sessions[0].session_id = Some("session".into());
    }
    view.browser_state.fleet = Some(fleet);
    view.browser_state.surface = browser::Surface::Workspace;
    live(view, cx);
    view.begin_session_rename("fleet-a", Place::Sidebar, window, cx);
    view.type_session_name("release", window, cx);
    view.session_edit_key(&key("enter"), window, cx);
    assert!(view.session_edit.is_none(), "the field keeps the keyboard");
    assert_eq!(view.renaming_to("fleet-a"), Some("release"));
}
fn answered(mut state: browser::State, phase: RenamePhase) -> browser::State {
    state.session_rename = Some(SessionRename {
        id: "fleet-a".into(),
        name: "release".into(),
        phase,
    });
    state
}
fn type_ls(view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    view.replace_text_in_range(None, "ls", window, cx);
    view.terminal_key(&key("enter"), window, cx);
}

/// Typed before the stream ends and after it, whatever the daemon answers.
#[gpui::test]
fn keys_after_return_reach_the_pane_once_and_in_order(cx: &mut TestAppContext) {
    for phase in [RenamePhase::Done, RenamePhase::Failed("No.".into())] {
        let (view, receiver, cx) = view_with(cx);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                renamed(view, true, window, cx);
                receiver.try_iter().for_each(drop);
                // The old stream still takes input: it is about to end.
                type_ls(view, window, cx);
                assert!(!view.input_interrupted, "a key was refused");
                let state = answered(view.browser_state.clone(), RenamePhase::Pending);
                view.apply_browser_state(Some(state), cx);
                assert!(sent(&receiver).is_empty(), "sent to a stream that ends");
                let state = dropped(view, false);
                view.apply_browser_state(Some(state), cx);
                view.replace_text_in_range(None, "pwd", window, cx);
                let state = answered(view.browser_state.clone(), phase.clone());
                view.apply_browser_state(Some(state), cx);
                assert!(sent(&receiver).is_empty());
                let state = back(view);
                view.apply_browser_state(Some(state), cx);
                let got: Vec<_> = (sent(&receiver).into_iter())
                    .map(|(id, text, token)| {
                        assert_eq!((&*id, token), (PANE, Some("b".repeat(64))));
                        text
                    })
                    .collect();
                assert_eq!(got, ["ls", "Enter", "pwd"]);
                assert!(!view.input_interrupted);
                view.browser_tick(cx);
                assert!(sent(&receiver).is_empty());
            })
        });
    }
}
/// The daemon refuses before the window let go: the keys go to the pane.
#[gpui::test]
fn keys_go_on_when_the_stream_never_ended(cx: &mut TestAppContext) {
    let (view, receiver, cx) = view_with(cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            renamed(view, true, window, cx);
            receiver.try_iter().for_each(drop);
            type_ls(view, window, cx);
            let refused = RenamePhase::Failed("Another window is renaming it.".into());
            let state = answered(view.browser_state.clone(), refused);
            view.apply_browser_state(Some(state), cx);
            view.browser_tick(cx);
            let got: Vec<_> = sent(&receiver).into_iter().map(|(_, t, _)| t).collect();
            assert_eq!(got, ["ls", "Enter"]);
        })
    });
}
/// Too long: none of them is sent, and the pane says how many.
#[gpui::test]
fn keys_that_cannot_wait_longer_are_counted(cx: &mut TestAppContext) {
    let (view, receiver, cx) = view_with(cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            renamed(view, true, window, cx);
            receiver.try_iter().for_each(drop);
            type_ls(view, window, cx);
            let state = dropped(view, false);
            view.apply_browser_state(Some(state), cx);
            // The limit counts from the drop, not from Return.
            view.browser_tick(cx);
            assert!(!view.not_sent_shown());
            view.age_pending_input_by(Duration::from_millis(5100));
            view.browser_tick(cx);
            assert!(view.not_sent_shown());
            assert_eq!(view.connection.keys_not_sent, 2);
            assert!(sent(&receiver).is_empty());
        })
    });
}
/// Return held down belongs to the name. Another session's name is no
/// concern of the pane: its keys go straight on.
#[gpui::test]
fn a_held_return_is_not_the_panes(cx: &mut TestAppContext) {
    for shown in [true, false] {
        let (view, receiver, cx) = view_with(cx);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                renamed(view, shown, window, cx);
                receiver.try_iter().for_each(drop);
                let mut held = key("enter");
                held.is_held = true;
                view.terminal_focus.focus(window, cx);
                view.terminal_key(&held, window, cx);
                view.replace_text_in_range(None, "ls", window, cx);
                let got: Vec<_> = sent(&receiver).into_iter().map(|(_, t, _)| t).collect();
                match shown {
                    true => assert!(got.is_empty()),
                    false => assert_eq!(got, ["ls"]),
                }
                assert!(!view.input_interrupted);
            })
        });
    }
}
