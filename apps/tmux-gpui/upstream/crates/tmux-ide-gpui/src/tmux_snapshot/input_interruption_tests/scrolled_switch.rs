//! Choosing another pane while the one on screen is scrolled up: by click, by
//! shortcut, and as a pane's header and the list do (`select`). What is typed
//! after the choice waits for the chosen pane and goes nowhere else.
use super::historical_selection_tests::history;
use super::window_switch_hold::choice;
use super::*;
use crate::tmux_snapshot::pending_input::{LEAVE_LIMIT, Target};

use std::time::Duration;

const OLD: &str = "pane-a";
const NEW: &str = "pane-b";
const THIRD: &str = "pane-c";

#[derive(Clone, Copy, Debug)]
enum By {
    Click,
    Shortcut,
    Select,
}
const WAYS: [By; 3] = [By::Click, By::Shortcut, By::Select];

/// Pane `OLD` on the left is selected and scrolled up; `NEW` and then `THIRD`
/// are beside it.
fn scrolled_up(view: &mut SnapshotView) {
    history(view);
    view.input_interrupted = false;
    let state = &mut view.browser_state;
    state.presence_revision = 1;
    state.selected_session = Some("session".into());
    state.panes = [OLD, NEW, THIRD].map(|id| choice(id, "window.one")).into();
    state.regions = serde_json::from_str(
        r#"[{"id":"pane-a","left":0,"top":0,"width":29,"height":20},{"id":"pane-b","left":30,"top":0,"width":14,"height":20},{"id":"pane-c","left":45,"top":0,"width":15,"height":20}]"#,
    )
    .unwrap();
    state.copy_region.as_mut().unwrap().width = 29;
    // The loop names no typing targets while the pane is scrolled up.
    state.input_targets = Vec::new();
}
fn choose(by: By, view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    choose_pane(by, NEW, view, window, cx);
}
/// The shortcut goes one pane to the right.
fn choose_pane(
    by: By,
    pane: &str,
    view: &mut SnapshotView,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    match by {
        By::Click => view.terminal_click(
            &MouseDownEvent {
                position: view.test_cell_point(if pane == NEW { 35. } else { 50. }, 2.),
                button: MouseButton::Left,
                ..Default::default()
            },
            window,
            cx,
        ),
        By::Shortcut => {
            assert!(view.pane_shortcut_key(&key("cmd-alt-right"), window, cx));
        }
        By::Select => view.select(Selection::Pane(pane.into()), window, cx),
    }
}
/// The panes show something new that is not drawn yet.
fn output(view: &mut SnapshotView) {
    let frame: crate::tmux_snapshot::display_frame::DisplayFrame =
        Arc::new(view.frame.as_ref().unwrap().legacy().as_ref().clone()).into();
    view.frame = Some(frame.clone());
    view.browser_state.frame = Some(frame);
}
/// The panes chosen and the text sent, with its pane, since the last look.
fn sent(receiver: &mpsc::Receiver<browser::Command>) -> (Vec<String>, Vec<(String, Input)>) {
    let (mut chosen, mut typed) = (Vec::new(), Vec::new());
    for command in receiver.try_iter() {
        match command {
            browser::Command::Pane { id, .. } => chosen.push(id),
            browser::Command::Input { id, input, .. } => typed.push((id, input)),
            _ => {}
        }
    }
    (chosen, typed)
}
/// The chosen pane is up and takes input.
fn up(view: &SnapshotView) -> browser::State {
    up_on(view, NEW)
}
fn up_on(view: &SnapshotView, pane: &str) -> browser::State {
    let mut state = view.browser_state.clone();
    state.request = view.browser_request;
    state.selected_pane = Some(pane.into());
    state.history_offset = 0;
    state.input_ready = true;
    let region = state.copy_region.as_mut().unwrap();
    let (left, width) = if pane == NEW { (30, 14) } else { (45, 15) };
    (region.id, region.left, region.width) = (pane.into(), left, width);
    state.input_targets = [(OLD, "a"), (NEW, "b"), (THIRD, "c")]
        .map(|(id, token)| Target {
            id: id.into(),
            token: token.repeat(64),
        })
        .into();
    state
}
fn each_way(
    cx: &mut TestAppContext,
    check: impl Fn(
        By,
        &mut SnapshotView,
        &mpsc::Receiver<browser::Command>,
        &mut Window,
        &mut Context<SnapshotView>,
    ),
) {
    for by in WAYS {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        receiver.try_iter().for_each(drop);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                scrolled_up(view);
                check(by, view, &receiver, window, cx);
            })
        });
    }
}

#[gpui::test]
fn keys_typed_after_leaving_a_scrolled_up_pane_reach_the_chosen_one(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        choose(by, view, window, cx);
        assert_eq!(sent(receiver), (vec![NEW.into()], vec![]), "{by:?}");
        view.replace_text_in_range(None, "one", window, cx);
        // The loop still publishes the old pane, scrolled up, meanwhile.
        let old = view.browser_state.clone();
        view.apply_browser_state(Some(old), cx);
        view.replace_text_in_range(None, "two", window, cx);
        view.terminal_key(&key("enter"), window, cx);
        assert_eq!(sent(receiver), (vec![], vec![]), "{by:?}: too early");
        assert!(!view.input_interrupted, "{by:?}");
        let state = up(view);
        view.apply_browser_state(Some(state), cx);
        let expected = [
            Input::Text("one".into()),
            Input::Text("two".into()),
            Input::Key("Enter".into()),
        ]
        .map(|input| (NEW.to_owned(), input));
        assert_eq!(sent(receiver).1, expected, "{by:?}");
        assert!(!view.input_interrupted, "{by:?}");
    });
}

/// Typing into the scrolled-up pane is refused; choosing another pane ends
/// that, and what was refused is not sent later.
#[gpui::test]
fn a_key_refused_before_the_choice_stays_refused_and_later_ones_go(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        view.replace_text_in_range(None, "refused", window, cx);
        assert!(view.input_interrupted, "{by:?}");
        assert_eq!(view.pane_notice().as_deref(), Some(HOW_TO_GO_ON), "{by:?}");
        assert_eq!(view.status_line(), HOW_TO_GO_ON, "{by:?}");
        assert_eq!(sent(receiver), (vec![], vec![]), "{by:?}");
        choose(by, view, window, cx);
        assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
        view.replace_text_in_range(None, "kept", window, cx);
        let state = up(view);
        view.apply_browser_state(Some(state), cx);
        assert_eq!(
            sent(receiver).1,
            vec![(NEW.to_owned(), Input::Text("kept".into()))],
            "{by:?}"
        );
    });
}

/// A choice that fails or takes too long sends none of the keys, to either
/// pane, and says so.
#[gpui::test]
fn keys_are_refused_with_a_notice_when_the_choice_fails(cx: &mut TestAppContext) {
    for late in [false, true] {
        each_way(cx, |by, view, receiver, window, cx| {
            choose(by, view, window, cx);
            assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
            view.replace_text_in_range(None, "held", window, cx);
            assert!(!view.input_interrupted, "{by:?}: held, not refused");
            let state = if late {
                // 3 s for the save and 3 s for the switch; never longer.
                view.age_pending_input_by(Duration::from_secs(6));
                up(view)
            } else {
                let mut old = view.browser_state.clone();
                old.request = view.browser_request;
                old.input_target_rejected = true;
                old
            };
            view.apply_browser_state(Some(state), cx);
            view.expire_pending_input(cx);
            assert!(view.input_interrupted, "{by:?}, late: {late}");
            view.replace_text_in_range(None, "rest", window, cx);
            assert_eq!(sent(receiver), (vec![], vec![]), "{by:?}, late: {late}");
        });
    }
}

/// The chosen pane was left scrolled up itself: it keeps its place, takes no
/// keys, and says in the pane how to go on.
fn up_scrolled(view: &SnapshotView) -> browser::State {
    let mut state = up(view);
    state.history_offset = 12;
    state.input_ready = false;
    state.input_targets = Vec::new();
    state.native_focus_target = Some(Target {
        id: NEW.into(),
        token: "b".repeat(64),
    });
    state
}
const HOW_TO_GO_ON: &str = "Not sent. Choose Back to live, then type again.";

#[gpui::test]
fn a_chosen_pane_that_is_scrolled_up_itself_refuses_keys_and_says_how_to_go_on(
    cx: &mut TestAppContext,
) {
    for typed_before in [true, false] {
        each_way(cx, |by, view, receiver, window, cx| {
            choose(by, view, window, cx);
            assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
            // First without its place, while that is looked up.
            let mut restoring = up_scrolled(view);
            restoring.history_offset = 0;
            view.apply_browser_state(Some(restoring), cx);
            if typed_before {
                view.replace_text_in_range(None, "held", window, cx);
                assert!(!view.input_interrupted, "{by:?}: held, not refused");
            }
            let state = up_scrolled(view);
            view.apply_browser_state(Some(state), cx);
            if !typed_before {
                assert_eq!(view.pane_notice(), None, "{by:?}: nothing was typed");
                view.replace_text_in_range(None, "late", window, cx);
            }
            assert!(view.input_interrupted, "{by:?}");
            assert_eq!(view.pane_notice().as_deref(), Some(HOW_TO_GO_ON), "{by:?}");
            view.replace_text_in_range(None, "more", window, cx);
            assert_eq!(sent(receiver), (vec![], vec![]), "{by:?}");
            assert_eq!(view.browser_state.history_offset, 12, "{by:?}");
            // What the notice says works, and nothing refused comes back.
            view.return_to_live(window, cx);
            let state = up(view);
            view.apply_browser_state(Some(state), cx);
            assert_eq!(view.pane_notice(), None, "{by:?}");
            view.replace_text_in_range(None, "after", window, cx);
            let expected = [Input::Scroll(0), Input::Text("after".into())]
                .map(|input| (NEW.to_owned(), input));
            assert_eq!(sent(receiver).1, expected, "{by:?}");
        });
    }
}

#[gpui::test]
fn the_refusal_is_drawn_in_the_chosen_pane(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            scrolled_up(view);
            choose(By::Shortcut, view, window, cx);
            view.replace_text_in_range(None, "held", window, cx);
            let state = up_scrolled(view);
            view.apply_browser_state(Some(state), cx);
        })
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(cx.debug_bounds("tmux-not-sent").is_some());
    view.read_with(cx, |view, _| {
        assert!(
            view.painted_layout.is_some(),
            "a click needs what was drawn"
        );
    });
}

/// Keys typed for the first choice are dropped, with a notice, by the next
/// one: they never land in the pane chosen after it.
#[gpui::test]
fn keys_held_for_one_choice_never_land_in_the_next(cx: &mut TestAppContext) {
    for held in ["text", "paste", "enter"] {
        each_way(cx, |by, view, receiver, window, cx| {
            choose(by, view, window, cx);
            assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
            let first = up(view);
            match held {
                "text" => view.replace_text_in_range(None, "for b", window, cx),
                "paste" => view.queue_input(Input::Paste("for\nb".into()), cx),
                _ => view.terminal_key(&key("enter"), window, cx),
            }
            choose_pane(by, THIRD, view, window, cx);
            assert_eq!(
                sent(receiver),
                (vec![THIRD.into()], vec![]),
                "{by:?}, {held}"
            );
            assert_eq!(
                view.status_line(),
                crate::tmux_snapshot::typing_burst::NOT_SENT,
                "{by:?}, {held}"
            );
            // The first choice's pane comes up late: not for it either.
            view.apply_browser_state(Some(first), cx);
            assert_eq!(sent(receiver), (vec![], vec![]), "{by:?}, {held}");
            view.replace_text_in_range(None, "for c", window, cx);
            let state = up_on(view, THIRD);
            view.apply_browser_state(Some(state), cx);
            assert_eq!(
                sent(receiver).1,
                vec![(THIRD.to_owned(), Input::Text("for c".into()))],
                "{by:?}, {held}"
            );
        });
    }
}

/// Only the user's own choice ends the block a refused key left. When tmux or
/// the app goes to another pane, the rest of the command stays refused.
#[gpui::test]
fn a_switch_nobody_chose_keeps_the_block_of_a_refused_key(cx: &mut TestAppContext) {
    // Also when the key was refused by a pane only just chosen: that block can
    // end by itself, but not through a switch.
    let ways = ["tmux", "session", "new chat", "ended drag"];
    for (made_by, just_chosen) in ways.into_iter().flat_map(|way| [(way, false), (way, true)]) {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        receiver.try_iter().for_each(drop);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                scrolled_up(view);
                if just_chosen {
                    view.typing.awaits(view.browser_request, false);
                }
                view.replace_text_in_range(None, "refused", window, cx);
                assert!(view.input_interrupted);
                match made_by {
                    "session" => view.open_session_pane(NEW.into(), window, cx),
                    "new chat" => land_a_chat(view, window, cx),
                    "ended drag" => end_a_drag(view, cx),
                    _ => {}
                }
            })
        });
        cx.run_until_parked();
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                let chosen = if made_by == "tmux" { 0 } else { 1 };
                assert_eq!(sent(&receiver).0.len(), chosen, "{made_by}");
                let state = up(view);
                view.apply_browser_state(Some(state), cx);
                assert!(view.input_interrupted, "{made_by}, {just_chosen}");
                view.replace_text_in_range(None, "rest", window, cx);
                assert_eq!(sent(&receiver), (vec![], vec![]), "{made_by}");
            })
        });
    }
}
/// A chat the user started has its pane now: the app goes there.
fn land_a_chat(view: &mut SnapshotView, window: &Window, cx: &mut Context<SnapshotView>) {
    use herdr_client::{
        tmux_daemon::{ChatHarness, ChatId, CreatedChat},
        tmux_topology::ChatBadge,
    };
    let chat_id = ChatId::try_from("chat_started00001".to_owned()).unwrap();
    let created = CreatedChat {
        chat_id: chat_id.clone(),
        semantic_pane_id: NEW.into(),
        pane: "%9".into(),
        session: "$1".into(),
        window: "@1".into(),
    };
    view.new_chat_answered(Ok(created), cx);
    let badge = ChatBadge {
        chat_id,
        harness: ChatHarness::ClaudeCode,
    };
    view.browser_state.chat_panes.insert(NEW.into(), badge);
    view.land_new_chat(window, cx);
}
/// A drag that ends without a swap: the app goes back to the pane that was
/// selected before it. The window sees that when it draws next.
fn end_a_drag(view: &mut SnapshotView, cx: &mut Context<SnapshotView>) {
    let facts = crate::tmux_snapshot::pane_move::Facts {
        cards: true,
        ..Default::default()
    };
    let state = &view.browser_state;
    let (session, regions) = (state.selected_session.clone(), state.regions.clone());
    let moving = &mut view.pointer.moving;
    let from = point(px(10.), px(10.));
    assert!(
        moving
            .press(OLD, from, view.browser_request, session, &regions, facts)
            .is_ok()
    );
    assert!(moving.moved(point(px(90.), px(10.)), None, &regions));
    moving.gesture.as_mut().unwrap().restore = Some(NEW.into());
    moving.cancel(cx.background_executor().now());
    cx.notify();
}

/// Saving the place comes before the switch, so keys wait longer than for a
/// pane left at its newest line.
#[gpui::test]
fn keys_outlast_a_slow_save_of_the_place(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        choose(by, view, window, cx);
        view.replace_text_in_range(None, "held", window, cx);
        view.age_pending_input_by(LEAVE_LIMIT - Duration::from_secs(1));
        sent(receiver);
        let state = up(view);
        view.apply_browser_state(Some(state), cx);
        let expected = vec![(NEW.to_owned(), Input::Text("held".into()))];
        assert_eq!(sent(receiver).1, expected, "{by:?}");
    });
}

/// The second click of a double click lands while the pane is on its way.
#[gpui::test]
fn a_double_click_chooses_once_and_keeps_what_was_typed(cx: &mut TestAppContext) {
    each_way(cx, |_, view, receiver, window, cx| {
        view.record_painted_layout();
        choose(By::Click, view, window, cx);
        view.replace_text_in_range(None, "held", window, cx);
        output(view);
        choose(By::Click, view, window, cx);
        assert_eq!(sent(receiver), (vec![NEW.into()], vec![]));
        assert!(!view.input_interrupted);
        let state = up(view);
        view.apply_browser_state(Some(state), cx);
        let expected = vec![(NEW.to_owned(), Input::Text("held".into()))];
        assert_eq!(sent(receiver).1, expected);
    });
}

/// Output between two draws moves no pane, so a click still chooses. After a
/// new layout the click may have been meant for another pane.
#[gpui::test]
fn a_click_needs_the_layout_the_user_saw_not_the_last_output(cx: &mut TestAppContext) {
    for moved in [false, true] {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        receiver.try_iter().for_each(drop);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                scrolled_up(view);
                view.record_painted_layout();
                output(view);
                if moved {
                    view.browser_state.regions[1].width -= 1;
                }
                choose(By::Click, view, window, cx);
                let expected = if moved { vec![] } else { vec![NEW.to_owned()] };
                assert_eq!(sent(&receiver).0, expected, "moved: {moved}");
            })
        });
    }
}

/// The same from a pane at its newest line: the second choice comes while the
/// first is on its way.
#[gpui::test]
fn a_second_choice_works_while_the_first_is_on_its_way(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        let live = browser::State {
            selected_pane: Some(OLD.into()),
            copy_region: view.browser_state.copy_region.clone(),
            request: view.browser_request,
            ..up(view)
        };
        view.apply_browser_state(Some(live), cx);
        choose(by, view, window, cx);
        view.replace_text_in_range(None, "for b", window, cx);
        choose_pane(by, THIRD, view, window, cx);
        view.replace_text_in_range(None, "for c", window, cx);
        assert_eq!(
            sent(receiver),
            (vec![NEW.into(), THIRD.into()], vec![]),
            "{by:?}"
        );
        let state = up_on(view, THIRD);
        view.apply_browser_state(Some(state), cx);
        let expected = vec![(THIRD.to_owned(), Input::Text("for c".into()))];
        assert_eq!(sent(receiver).1, expected, "{by:?}");
    });
}

/// A block no key caused says nothing of keys. As on a live pane, a click on
/// another pane ends it; the shortcut, a header and the list do not.
#[gpui::test]
fn a_block_without_a_refused_key_ends_with_a_click_only(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        view.interrupt_input(cx);
        assert_eq!(view.pane_notice(), None, "{by:?}");
        choose(by, view, window, cx);
        assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
        assert_eq!(view.input_interrupted, !matches!(by, By::Click), "{by:?}");
    });
}

/// Choosing the pane that is selected already is not going to another one.
#[gpui::test]
fn choosing_the_same_pane_keeps_the_block_of_a_refused_key(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(32);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            scrolled_up(view);
            view.replace_text_in_range(None, "refused", window, cx);
            view.select(Selection::Pane(OLD.into()), window, cx);
            assert!(view.input_interrupted);
            view.replace_text_in_range(None, "rest", window, cx);
            assert_eq!(sent(&receiver).1, vec![]);
        })
    });
}

/// A refused key counts until typing is possible again, not for a later block
/// that no key caused.
#[gpui::test]
fn a_refused_key_is_forgotten_once_typing_was_possible(cx: &mut TestAppContext) {
    each_way(cx, |by, view, receiver, window, cx| {
        view.replace_text_in_range(None, "refused", window, cx);
        assert_eq!(view.pane_notice().as_deref(), Some(HOW_TO_GO_ON), "{by:?}");
        view.clear_input_latch();
        view.interrupt_input(cx);
        assert_eq!(view.pane_notice(), None, "{by:?}");
        choose(by, view, window, cx);
        assert_eq!(sent(receiver).0, vec![NEW.to_owned()], "{by:?}");
        assert_eq!(view.input_interrupted, !matches!(by, By::Click), "{by:?}");
    });
}
