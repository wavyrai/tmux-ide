//! #1023: keys typed after choosing a pane or a session, through the window's
//! own key events and text input, as the Mac sends them: a key draws the
//! window first, so what the click left on screen decides what takes it.
use super::window_switch_hold::*;
use super::*;
use crate::tmux_snapshot::{browser_tick::Next, pending_input::Target};

type Sent = Vec<(String, Option<String>, String)>;
/// Every input sent: its pane, its target token, and what was typed.
fn typed(receiver: &mpsc::Receiver<browser::Command>) -> Sent {
    receiver
        .try_iter()
        .filter_map(|command| match command {
            browser::Command::Input {
                id,
                input_target,
                input: Input::Text(text) | Input::Key(text),
                ..
            } => Some((id, input_target, text)),
            _ => None,
        })
        .collect()
}
/// `keys` one by one on `pane`, under the new window's token.
fn all(pane: &str, keys: &[&str]) -> Sent {
    let token = if pane == FAR { "b" } else { "c" }.repeat(64);
    keys.iter()
        .map(|key| (pane.into(), Some(token.clone()), (*key).into()))
        .collect()
}
type View<'a> = (
    Entity<SnapshotView>,
    mpsc::Receiver<browser::Command>,
    &'a mut VisualTestContext,
);
fn open(cx: &mut TestAppContext) -> View<'_> {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.frame = Some(native_frame());
            ready(view, true);
            let state = view.browser_state.clone();
            view.apply_browser_state(Some(state), cx);
        });
    });
    cx.run_until_parked();
    receiver.try_iter().for_each(drop);
    (view, receiver, cx)
}
fn choose(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, selection: Selection) {
    cx.update(|window, cx| view.update(cx, |view, cx| view.select(selection, window, cx)));
}
fn publish(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, state: browser::State) {
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.apply_browser_state(Some(state), cx);
            view.finish_session_open(window, cx);
        });
    });
    cx.run_until_parked();
    // The window asks for its own size once the pane is up; tmux applies it.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let state = &view.browser_state;
            if state.input_ready && state.frame.is_some() {
                let state = browser::State {
                    frame: Some(fitted(view)),
                    ..state.clone()
                };
                view.apply_browser_state(Some(state), cx);
            }
        });
    });
    cx.run_until_parked();
}
fn read<T>(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    read: impl FnOnce(&SnapshotView) -> T,
) -> T {
    view.read_with(cx, |view, _| read(view))
}
fn up(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, pane: &str) -> browser::State {
    read(view, cx, |view| browser::State {
        frame: Some(fitted(view)),
        status: "Connected".into(),
        switching_to: None,
        presence_revision: 1,
        surface: browser::Surface::Workspace,
        selected_session: Some("session".into()),
        ..switched(view, pane)
    })
}
/// The chosen window's frame, at the size this window fits it to.
fn fitted(view: &SnapshotView) -> crate::tmux_snapshot::display_frame::DisplayFrame {
    let (_, width, height) = view.last_resize.unwrap();
    let crate::tmux_snapshot::display_frame::DisplayFrame::Native(one) = native_frame() else {
        unreachable!()
    };
    let row: Arc<[_]> = vec![one.rows[0][0].clone(); usize::from(width)].into();
    crate::tmux_snapshot::display_frame::DisplayFrame::Native(Arc::new(
        crate::terminal_painter::NativeFrame {
            width,
            height,
            cursor: None,
            rows: vec![row; usize::from(height)],
        },
    ))
}
/// What the terminal loop publishes while the chosen window's stream opens.
fn opening(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    read(view, cx, |view| browser::State {
        request: view.browser_request,
        ..view.browser_state.clone()
    })
}
/// Nothing is typed for this long. The window's loop runs at its deadlines.
fn pause(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, by: std::time::Duration) {
    cx.executor().advance_clock(by);
    cx.run_until_parked();
    tick(view, cx);
}
fn tick(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|_, cx| view.update(cx, |view, cx| view.browser_tick(cx)));
}
const OVER: std::time::Duration = std::time::Duration::from_millis(1100);

/// Case 1, a first visit: the old window's picture is up while the stream of
/// the chosen one opens, and keys come before, during and after.
#[gpui::test]
fn keys_typed_right_after_choosing_another_window_all_arrive(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("l s");
    let state = opening(&view, cx);
    assert!(state.retained_preview);
    publish(&view, cx, state);
    cx.simulate_keystrokes("enter p");
    assert_eq!(typed(&receiver), [], "sent before the pane takes input");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert_eq!(typed(&receiver), all(FAR, &["l", "s", "Enter", "p"]));
    cx.simulate_keystrokes("w");
    assert_eq!(typed(&receiver), [(FAR.into(), None, "w".into())]);
}

/// Case 1, a return: the window's stream is still there and is up at once.
#[gpui::test]
fn keys_typed_right_after_returning_to_a_window_all_arrive(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("a");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    cx.simulate_keystrokes("b enter");
    let sent = typed(&receiver);
    assert_eq!(
        sent.iter()
            .map(|(id, _, key)| (id.as_str(), key.as_str()))
            .collect::<Vec<_>>(),
        [(FAR, "a"), (FAR, "b"), (FAR, "Enter")]
    );
}

/// The stream is up before the first key: nothing waits for it any more.
#[gpui::test]
fn a_key_typed_once_the_chosen_window_is_up_is_not_held(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    cx.simulate_keystrokes("a");
    let sent = typed(&receiver);
    assert_eq!(sent.len(), 1, "held with nothing to wait for");
    assert_eq!((sent[0].0.as_str(), sent[0].2.as_str()), (FAR, "a"));
}

fn on_home(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.sessions = vec![choice("session", "")];
            view.select(Selection::Home, window, cx);
        });
    });
    let state = read(view, cx, |view| browser::State {
        request: view.browser_request,
        surface: browser::Surface::Home,
        home_phase: browser::HomePhase::Live,
        presence_revision: 1,
        sessions: view.browser_state.sessions.clone(),
        ..Default::default()
    });
    publish(view, cx, state);
}
/// The session's panes are known, its stream isn't up yet.
fn catalog(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    read(view, cx, |view| browser::State {
        request: view.browser_request,
        surface: browser::Surface::Workspace,
        selected_session: Some("session".into()),
        session_catalog_complete: true,
        preferred_pane: Some(FAR.into()),
        panes: vec![choice(FAR, "window.two"), choice(OTHER, "window.two")],
        presence_revision: 1,
        status: "Opening terminal".into(),
        ..Default::default()
    })
}

/// Case 2: back from Home to a session whose stream has to be opened again.
#[gpui::test]
fn keys_typed_after_choosing_a_session_wait_for_its_pane(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    on_home(&view, cx);
    receiver.try_iter().for_each(drop);
    choose(&view, cx, Selection::Session("session".into()));
    cx.simulate_keystrokes("l");
    let state = catalog(&view, cx);
    publish(&view, cx, state);
    cx.simulate_keystrokes("s");
    // A stream that still connects reports no focus revision.
    let mut state = opening(&view, cx);
    state.status = "Connecting terminal".into();
    state.presence_revision = 0;
    publish(&view, cx, state);
    cx.simulate_keystrokes("enter");
    assert_eq!(typed(&receiver), []);
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert_eq!(typed(&receiver), all(FAR, &["l", "s", "Enter"]));
    assert!(!read(&view, cx, |view| view.input_interrupted));
}

/// Held for longer than the limit, every key is dropped with a notice. Keys
/// that go on are the same burst and refused with it, pane ready or not. Once
/// nothing was typed for a moment, typing works again without a click.
#[gpui::test]
fn a_dropped_burst_is_refused_whole_and_then_typing_works_again(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("r m");
    let state = opening(&view, cx);
    publish(&view, cx, state);
    cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
    tick(&view, cx);
    assert!(read(&view, cx, |view| view.input_interrupted));
    assert_eq!(
        read(&view, cx, SnapshotView::status_line),
        "Not sent. Type again in a moment."
    );
    cx.simulate_keystrokes("space x");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    for key in ["y", "z", "enter"] {
        pause(&view, cx, OVER / 2);
        cx.simulate_keystrokes(key);
    }
    assert_eq!(typed(&receiver), [], "the rest of the burst was sent");
    let now = cx.executor().now();
    assert!(
        read(&view, cx, |view| view.tick_next(now)) != Next::Idle,
        "nothing wakes the window when the burst is over"
    );
    pause(&view, cx, OVER);
    assert!(
        !read(&view, cx, |view| view.input_interrupted),
        "still blocked"
    );
    cx.simulate_keystrokes("l s");
    let sent = typed(&receiver);
    assert_eq!(
        sent.iter()
            .map(|(id, _, key)| (id.as_str(), key.as_str()))
            .collect::<Vec<_>>(),
        [(FAR, "l"), (FAR, "s")]
    );
    pause(&view, cx, OVER * 3);
    assert!(!read(&view, cx, |view| view
        .status_line()
        .contains("Not sent")));
}

/// The end of a burst waits for the pane: a quiet moment while its window is
/// still opening does not let the next key in, nor one on another pane.
#[gpui::test]
fn typing_stays_refused_until_the_chosen_pane_is_ready(cx: &mut TestAppContext) {
    for landed in [FAR, OTHER] {
        let (view, receiver, cx) = open(cx);
        choose(&view, cx, Selection::Pane(FAR.into()));
        cx.simulate_keystrokes("a");
        cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
        tick(&view, cx);
        pause(&view, cx, OVER);
        tick(&view, cx);
        assert!(read(&view, cx, |view| view.input_interrupted));
        let state = up(&view, cx, landed);
        publish(&view, cx, state);
        // The wait starts only now: keys typed before may not have been seen.
        assert!(read(&view, cx, |view| view.input_interrupted));
        pause(&view, cx, OVER);
        assert_eq!(
            read(&view, cx, |view| view.input_interrupted),
            landed != FAR
        );
        cx.simulate_keystrokes("b");
        assert_eq!(
            typed(&receiver).len(),
            usize::from(landed == FAR),
            "{landed}"
        );
    }
}

/// A refused key that is still down repeats after any delay: no new typing.
#[gpui::test]
fn a_refused_key_still_held_down_is_never_sent(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("a");
    cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
    cx.simulate_keystrokes("enter");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    pause(&view, cx, OVER);
    assert!(!read(&view, cx, |view| view.input_interrupted));
    let press = |cx: &mut VisualTestContext, is_held| {
        cx.simulate_event(KeyDownEvent {
            is_held,
            ..key("enter")
        });
    };
    press(cx, true);
    assert_eq!(typed(&receiver), [], "a repeat of the refused key was sent");
    press(cx, false);
    press(cx, true);
    assert_eq!(
        typed(&receiver).len(),
        2,
        "a new press and its repeat are typing"
    );
}

/// More than a hold takes: none of it is sent, not its beginning either.
#[gpui::test]
fn a_burst_over_the_limit_is_dropped_whole(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes(&["a"; 65].join(" "));
    assert!(read(&view, cx, |view| view.input_interrupted));
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert_eq!(typed(&receiver), []);
}

/// Another choice before the first one's window is up: what was typed for the
/// first is dropped, and what follows goes to the second.
#[gpui::test]
fn a_second_choice_gets_only_what_is_typed_after_it(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("a b");
    let state = opening(&view, cx);
    publish(&view, cx, state);
    choose(&view, cx, Selection::Pane(OTHER.into()));
    assert!(read(&view, cx, |view| view
        .status_line()
        .contains("Not sent")));
    cx.simulate_keystrokes("c enter");
    let state = up(&view, cx, OTHER);
    publish(&view, cx, state);
    assert_eq!(typed(&receiver), all(OTHER, &["c", "Enter"]));
}

/// Choosing a session that turns out to be another one, or none, sends
/// nothing anywhere.
#[gpui::test]
fn keys_for_a_session_never_reach_another_one(cx: &mut TestAppContext) {
    for other in [Some("elsewhere"), None] {
        let (view, receiver, cx) = open(cx);
        on_home(&view, cx);
        receiver.try_iter().for_each(drop);
        choose(&view, cx, Selection::Session("session".into()));
        cx.simulate_keystrokes("a");
        let mut state = up(&view, cx, FAR);
        state.selected_session = other.map(str::to_owned);
        publish(&view, cx, state);
        cx.simulate_keystrokes("b");
        assert_eq!(typed(&receiver), [], "{other:?}");
        assert!(read(&view, cx, |view| view.input_interrupted), "{other:?}");
    }
}

/// A gesture's latch does not lift by itself, a choice in the sidebar or not.
#[gpui::test]
fn any_other_block_still_needs_the_click(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    cx.update(|_, cx| view.update(cx, |view, cx| view.interrupt_input(cx)));
    pause(&view, cx, OVER);
    tick(&view, cx);
    assert!(read(&view, cx, |view| view.input_interrupted));
    choose(&view, cx, Selection::Pane(FAR.into()));
    cx.simulate_keystrokes("a");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    pause(&view, cx, OVER);
    tick(&view, cx);
    cx.simulate_keystrokes("b");
    assert_eq!(typed(&receiver), []);
    assert!(read(&view, cx, |view| view.input_interrupted));
}

/// Once a key reached the chosen pane, what follows it must not run alone: a
/// later refusal needs the click, as before.
#[gpui::test]
fn a_refusal_after_the_first_key_arrived_needs_the_click(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    let state = up(&view, cx, FAR);
    publish(&view, cx, state.clone());
    cx.simulate_keystrokes("a");
    publish(
        &view,
        cx,
        browser::State {
            input_ready: false,
            input_targets: vec![],
            ..state.clone()
        },
    );
    cx.simulate_keystrokes("b");
    publish(&view, cx, state);
    pause(&view, cx, OVER);
    tick(&view, cx);
    assert!(read(&view, cx, |view| view.input_interrupted));
}

/// One click on a ready terminal ends any block, also when the click chooses
/// another pane of the window and also while its output goes on changing.
#[gpui::test]
fn one_click_on_another_pane_ends_the_block(cx: &mut TestAppContext) {
    for repainting in [false, true] {
        let (view, receiver, cx) = open(cx);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.browser_state.regions = serde_json::from_str(&format!(
                    r#"[{{"id":"{OLD}","left":0,"top":2,"width":1,"height":1}},{{"id":"{OTHER}","left":0,"top":0,"width":1,"height":1}}]"#
                ))
                .unwrap();
                view.browser_state.native_focus_target = Some(Target {
                    id: OLD.into(),
                    token: "a".repeat(64),
                });
                view.painted_frame = view.frame.clone();
                view.record_painted_focus();
                if repainting {
                    view.frame = Some(native_frame());
                    view.browser_state.frame = view.frame.clone();
                }
                view.interrupt_input(cx);
                view.terminal_click(
                    &MouseDownEvent {
                        position: view.test_cell_point(0.5, 0.25),
                        button: MouseButton::Left,
                        ..Default::default()
                    },
                    window,
                    cx,
                );
                assert!(!view.input_interrupted, "repainting: {repainting}");
            });
        });
        let chosen = receiver
            .try_iter()
            .any(|command| matches!(command, browser::Command::Pane { id, .. } if id == OTHER));
        assert!(chosen, "repainting: {repainting}");
    }
}

/// A choice the terminal loop has no room for leaves the window as it is:
/// keys meant for the pane that was not chosen must not run in the old one.
#[gpui::test]
fn keys_after_a_choice_that_was_not_sent_do_not_reach_the_old_pane(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            let sender = view.browser_commands.as_ref().unwrap();
            while (sender.try_send(browser::Command::Home { request: 1 })).is_ok() {}
        });
    });
    choose(&view, cx, Selection::Pane(FAR.into()));
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("a");
    assert_eq!(typed(&receiver), []);
}

/// The chosen window never gets the size this window asks for (another
/// client holds it). Keys waiting for that are dropped, and typing works
/// again by itself, as nothing had reached the pane.
#[gpui::test]
fn a_window_that_keeps_its_size_does_not_leave_typing_blocked(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    let mut state = up(&view, cx, FAR);
    state.frame = Some(native_frame());
    cx.update(|_, cx| view.update(cx, |view, cx| view.apply_browser_state(Some(state), cx)));
    cx.run_until_parked();
    cx.simulate_keystrokes("a");
    assert_eq!(typed(&receiver), [], "held for the new size");
    cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
    tick(&view, cx);
    assert!(read(&view, cx, |view| view.input_interrupted));
    pause(&view, cx, OVER);
    cx.simulate_keystrokes("b");
    assert_eq!(typed(&receiver), [(FAR.into(), None, "b".into())]);
}

/// A session of another machine: its Home loads first, where no terminal
/// takes keys. What was typed is dropped, and what is typed there is not seen,
/// so nothing is sent until a quiet moment after the pane is up.
#[gpui::test]
fn a_session_of_another_machine_starts_with_a_quiet_moment(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    on_home(&view, cx);
    receiver.try_iter().for_each(drop);
    choose(&view, cx, Selection::Session("session".into()));
    cx.simulate_keystrokes("r m");
    let loading = read(&view, cx, |view| browser::State {
        request: view.browser_request,
        surface: browser::Surface::Home,
        home_phase: browser::HomePhase::Loading,
        presence_revision: 1,
        ..Default::default()
    });
    publish(&view, cx, loading);
    pause(&view, cx, OVER * 4);
    let now = cx.executor().now();
    assert_eq!(read(&view, cx, |view| view.tick_next(now)), Next::Idle);
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    cx.simulate_keystrokes("x enter");
    assert_eq!(typed(&receiver), [], "the end of the burst was sent");
    pause(&view, cx, OVER);
    cx.simulate_keystrokes("l");
    assert_eq!(typed(&receiver), [(FAR.into(), None, "l".into())]);
}
