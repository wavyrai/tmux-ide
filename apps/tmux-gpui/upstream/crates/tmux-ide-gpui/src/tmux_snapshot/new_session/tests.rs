#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;
use gpui::{Modifiers, VisualTestContext, px, size};
use std::sync::mpsc;
fn choice(id: &str, label: &str) -> browser::Choice {
    browser::Choice {
        id: id.into(),
        label: label.into(),
        pane_count: None,
        window_id: None,
        browser_icon: None,
        display_name_source: None,
        window_label: None,
        largest_window: None,
    }
}
fn make_view(
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
    sender: mpsc::SyncSender<browser::Command>,
) -> SnapshotView {
    crate::tmux_snapshot::fit_test_support::fixture_view(
        window,
        cx,
        sender,
        0,
        browser::State {
            request: 0,
            workspace_agents: None,
            home_agents: None,
            attention_supported: false,
            attention_selection_rejected: None,
            attention_agents: None,
            create_session: Some(browser::CreateSession {
                phase: browser::CreatePhase::Idle,
                error: None,
                revision: 0,
            }),
            surface: browser::Surface::Home,
            home_phase: browser::HomePhase::Live,
            input_ready: true,
            sessions: vec![choice("session-a", "Session Alpha")],
            panes: vec![choice("pane-a", "Editor")],
            selected_session: Some("session-a".into()),
            ..Default::default()
        },
    )
}

fn draw(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.draw(cx).clear(cx));
}
fn click(cx: &mut VisualTestContext, name: &'static str) {
    let button = cx.debug_bounds(name).unwrap();
    cx.simulate_click(button.center(), Modifiers::default());
    draw(cx);
}
fn phase(view: &mut SnapshotView, phase: browser::CreatePhase, why: Option<&str>) {
    view.browser_state.create_session = Some(browser::CreateSession {
        phase,
        error: why.map(str::to_owned),
        revision: 1,
    });
}
/// The new sessions that were asked for, and nothing else but them.
#[track_caller]
fn asked(receiver: &mpsc::Receiver<browser::Command>) -> Vec<(u64, NewSessionFrom)> {
    (receiver.try_iter())
        .filter_map(|command| match command {
            browser::Command::CreateSession { request, from } => Some((request, from)),
            _ => None,
        })
        .collect()
}
#[test]
fn the_buttons_words_have_no_dots() {
    assert_eq!(NEW_SESSION, "New session");
}
/// No form: the click is the request, and Home stays as it was meanwhile.
#[gpui::test]
fn one_click_or_a_double_click_starts_one_session(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(900.), px(600.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    let button = cx.debug_bounds("home-new-session").unwrap().center();
    for click_count in 1..=2 {
        cx.simulate_event(MouseDownEvent {
            position: button,
            modifiers: Modifiers::default(),
            button: MouseButton::Left,
            click_count,
            first_mouse: false,
        });
        cx.simulate_event(MouseUpEvent {
            position: button,
            modifiers: Modifiers::default(),
            button: MouseButton::Left,
            click_count,
        });
        draw(cx);
        assert!(cx.debug_bounds("new-session-creating").is_some());
    }
    assert_eq!(asked(&receiver), [(1, NewSessionFrom::Selected)]);
    view.read_with(cx, |view, _| {
        assert_eq!(view.browser_request, 1);
        assert_eq!(view.browser_state.surface, browser::Surface::Home);
        assert!(view.creating_session());
        assert!(!view.browser_state.sessions.is_empty());
        assert!(!view.browser_state.input_ready);
    });
}
/// The first press's session is open after 200 ms, and the plus stands in
/// that window too: the second press of the same double click does nothing.
#[gpui::test]
fn the_end_of_a_double_click_starts_nothing(cx: &mut TestAppContext) {
    for button in [
        "home-new-session",
        "home-new-local-session",
        "application-new-session",
    ] {
        for (click_count, started) in [(2, 0), (3, 0), (1, 1)] {
            let (sender, receiver) = mpsc::sync_channel(64);
            let (_view, cx) = cx.add_window_view(|window, cx| {
                let mut view = make_view(window, cx, sender);
                let fleet = crate::tmux_snapshot::session_edit::fleet_for_test();
                view.browser_state.fleet = Some(fleet);
                view
            });
            cx.simulate_resize(size(px(1300.), px(800.)));
            draw(cx);
            receiver.try_iter().for_each(drop);
            let position = cx.debug_bounds(button).unwrap().center();
            cx.simulate_event(MouseDownEvent {
                position,
                modifiers: Modifiers::default(),
                button: MouseButton::Left,
                click_count,
                first_mouse: false,
            });
            cx.simulate_event(MouseUpEvent {
                position,
                modifiers: Modifiers::default(),
                button: MouseButton::Left,
                click_count,
            });
            assert_eq!(asked(&receiver).len(), started, "{button} {click_count}");
        }
    }
}
#[gpui::test]
fn a_failure_says_why_and_try_again_asks_once_more(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        let fleet = crate::tmux_snapshot::session_edit::fleet_for_test();
        view.browser_state.fleet = Some(fleet);
        phase(&mut view, browser::CreatePhase::Failed, Some("Couldn't."));
        view
    });
    cx.simulate_resize(size(px(900.), px(600.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    assert!(cx.debug_bounds("new-session-failed").is_some());
    click(cx, "new-session-again");
    assert_eq!(asked(&receiver), [(1, NewSessionFrom::Again)]);
    // The reason keeps its row until the answer, so the list stays put.
    assert!(cx.debug_bounds("new-session-failed").is_some());
    assert!(cx.debug_bounds("new-session-again").is_none());
    assert!(cx.debug_bounds("new-session-creating").is_some());
    // The machine's tmux is gone: there is nothing to try it on.
    view.update(cx, |view, cx| {
        view.browser_state.request = 1;
        phase(view, browser::CreatePhase::Failed, Some("Couldn't."));
        view.browser_state.fleet.as_mut().unwrap().groups[0]
            .servers
            .clear();
        cx.notify();
    });
    draw(cx);
    click(cx, "new-session-again");
    assert!(asked(&receiver).is_empty());
}
#[gpui::test]
fn nothing_starts_without_a_live_list_or_a_free_queue(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(1);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(900.), px(600.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    // The queue is full: the click is lost, and the next one works.
    view.read_with(cx, |view, _| {
        let sender = view.browser_commands.as_ref().unwrap();
        sender
            .try_send(browser::Command::Home { request: 9 })
            .unwrap();
    });
    click(cx, "home-new-session");
    view.read_with(cx, |view, _| {
        assert_eq!(view.browser_request, 0);
        assert!(!view.creating_session());
    });
    assert!(asked(&receiver).is_empty());
    view.update(cx, |view, cx| {
        view.browser_state.home_phase = browser::HomePhase::Loading;
        assert!(!view.can_create_session());
        view.browser_state.home_phase = browser::HomePhase::Live;
        view.browser_request = 1;
        assert!(!view.can_create_session());
        view.browser_request = 0;
        assert!(view.can_create_session());
        cx.notify();
    });
    draw(cx);
    click(cx, "home-new-session");
    assert_eq!(asked(&receiver).len(), 1);
}

mod local;
mod remote;
