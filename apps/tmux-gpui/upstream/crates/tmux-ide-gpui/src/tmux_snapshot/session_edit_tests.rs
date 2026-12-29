#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_snapshot::{
    browser::{RenamePhase, SessionRename},
    fit_test_support::fixture_view,
};
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};
use std::sync::mpsc;

type Sent = mpsc::Receiver<browser::Command>;
const HOME_ROW: &str = "fleet-session-0-0";
const HOME_NAME: &str = "fleet-session-name-0-0";

/// Home and the sidebar, both with the sessions "api" and "notes".
fn window(cx: &mut TestAppContext) -> (Entity<SnapshotView>, &mut VisualTestContext, Sent) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let state = browser::State {
            surface: browser::Surface::Home,
            home_phase: browser::HomePhase::Live,
            fleet: Some(fleet_for_test()),
            ..Default::default()
        };
        fixture_view(window, cx, sender, 0, state)
    });
    cx.simulate_resize(size(px(1300.), px(800.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    (view, cx, receiver)
}
fn draw(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.draw(cx).clear(cx));
}
fn click(cx: &mut VisualTestContext, at: Point<Pixels>, button: MouseButton) {
    cx.simulate_mouse_down(at, button, Modifiers::default());
    cx.simulate_mouse_up(at, button, Modifiers::default());
    draw(cx);
}
fn press(cx: &mut VisualTestContext, name: &'static str) {
    let at = cx.debug_bounds(name).unwrap().center();
    click(cx, at, MouseButton::Left);
}
fn renames(sent: &Sent) -> Vec<(String, String)> {
    (sent.try_iter())
        .filter_map(|command| match command {
            browser::Command::RenameSession { id, name, .. } => Some((id, name)),
            _ => None,
        })
        .collect()
}
/// The sidebar's row of "api".
fn sidebar_row(cx: &mut VisualTestContext) -> Point<Pixels> {
    let rows = [
        "tmux-sidebar-row-0",
        "tmux-sidebar-row-1",
        "tmux-sidebar-row-2",
        "tmux-sidebar-row-3",
    ];
    for row in rows {
        let Some(bounds) = cx.debug_bounds(row) else {
            continue;
        };
        click(cx, bounds.center(), MouseButton::Right);
        if cx.debug_bounds("session-menu").is_some() {
            cx.simulate_keystrokes("escape");
            draw(cx);
            return bounds.center();
        }
    }
    panic!("no session in the sidebar")
}
fn begin(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, place: Place) {
    cx.update(|window, cx| {
        view.update(cx, |v, cx| {
            v.begin_session_rename("fleet-a", place, window, cx)
        });
    });
    draw(cx);
}
fn answer(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, name: &str, phase: RenamePhase) {
    view.update(cx, |view, cx| {
        let mut state = view.browser_state.clone();
        state.session_rename = Some(SessionRename {
            id: "fleet-a".into(),
            name: name.into(),
            phase,
        });
        view.apply_browser_state(Some(state), cx);
    });
    draw(cx);
}
fn editing(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> bool {
    view.read_with(cx, |view, _| view.session_edit.is_some())
}

/// On both rows: right-click, Rename, type, Return.
#[gpui::test]
fn a_session_is_renamed_where_its_name_stands(cx: &mut TestAppContext) {
    for place in [Place::Home, Place::Sidebar] {
        let (view, cx, sent) = window(cx);
        let row = match place {
            Place::Home => cx.debug_bounds(HOME_ROW).unwrap().center(),
            Place::Sidebar => sidebar_row(cx),
        };
        click(cx, row, MouseButton::Right);
        // The menu opens at the pointer.
        let menu = cx.debug_bounds("session-menu").unwrap();
        assert!((menu.left() - row.x).abs() < px(3.), "{menu:?} at {row:?}");
        assert!((menu.top() - row.y).abs() < px(3.), "{menu:?} at {row:?}");
        press(cx, "session-menu/Rename");
        assert!(cx.debug_bounds("session-menu").is_none());
        let field = cx.debug_bounds("session-name-field").unwrap();
        assert!(field.top() < row.y && row.y < field.bottom());
        // The old name is selected, so typing replaces it.
        cx.simulate_input("release build");
        cx.simulate_keystrokes("enter");
        draw(cx);
        let wanted = ("fleet-a".to_owned(), "release build".to_owned());
        assert_eq!(renames(&sent), [wanted], "{place:?}");
        // The field is gone, and the row has the new name already.
        assert!(!editing(&view, cx));
        assert!(cx.debug_bounds("session-name-field").is_none());
        let shown = |view: &SnapshotView| view.renaming_to("fleet-a").map(str::to_owned);
        assert_eq!(
            view.read_with(cx, |view, _| shown(view)).as_deref(),
            Some("release build")
        );
        answer(&view, cx, "release build", RenamePhase::Done);
        assert_eq!(view.read_with(cx, |view, _| shown(view)), None);
        assert!(
            view.read_with(cx, |view, _| view.said_of_session())
                .is_none()
        );
    }
}
#[gpui::test]
fn escape_and_the_same_name_change_nothing(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    cx.simulate_input("release");
    cx.simulate_keystrokes("escape");
    draw(cx);
    assert!(!editing(&view, cx));
    assert!(cx.debug_bounds(HOME_NAME).is_some());
    begin(&view, cx, Place::Home);
    cx.simulate_keystrokes("enter");
    draw(cx);
    assert!(!editing(&view, cx));
    assert!(renames(&sent).is_empty());
}
/// A click elsewhere keeps a good name and drops one that can't be used.
#[gpui::test]
fn a_click_elsewhere_saves_a_good_name_only(cx: &mut TestAppContext) {
    for (name, saved) in [("release", 1), ("v2.1", 1), ("$x", 0)] {
        let (view, cx, sent) = window(cx);
        begin(&view, cx, Place::Home);
        cx.simulate_input(name);
        click(cx, point(px(900.), px(700.)), MouseButton::Left);
        assert_eq!(renames(&sent).len(), saved, "{name}");
        assert!(!editing(&view, cx));
    }
}
/// "New session" works while a name is typed: a good name is saved first.
#[gpui::test]
fn a_new_session_saves_the_name_that_is_typed(cx: &mut TestAppContext) {
    for place in [Place::Home, Place::Sidebar] {
        for button in ["home-new-local-session", "application-new-session"] {
            for (name, saved) in [("release", true), ("$x", false)] {
                let (view, cx, sent) = window(cx);
                begin(&view, cx, place);
                cx.simulate_input(name);
                draw(cx);
                press(cx, button);
                let sent: Vec<_> = (sent.try_iter())
                    .filter_map(|command| match command {
                        browser::Command::RenameSession { name, .. } => Some(name),
                        browser::Command::CreateSession { .. } => Some("a new session".into()),
                        _ => None,
                    })
                    .collect();
                let wanted: &[&str] = match saved {
                    true => &["release", "a new session"],
                    false => &["a new session"],
                };
                assert_eq!(sent, wanted, "{place:?} {button}");
                assert!(!editing(&view, cx));
            }
        }
    }
}
/// The same without the pointer, as from the keyboard or the welcome.
#[gpui::test]
fn a_new_session_from_the_keyboard_saves_the_name_too(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    cx.simulate_input("release");
    view.update_in(cx, |view, window, cx| {
        view.open_local_session(view.browser_request, window, cx);
    });
    assert_eq!(renames(&sent), [("fleet-a".into(), "release".into())]);
    assert!(view.read_with(cx, |view, _| view.creating_session()));
}
/// The field stands where the name stood, and the agent beside it stays.
#[gpui::test]
fn the_field_leaves_the_agents_in_sight(cx: &mut TestAppContext) {
    const AGENT: &str = "fleet-session-agent-0-0";
    let (view, cx, _sent) = window(cx);
    let roster = serde_json::json!({"revision": 4, "phase": "live", "rows": [
        {"key": "one", "sessionId": "fleet-a", "paneId": "pane-exact", "name": "Agent",
        "sessionLabel": "api", "status": "BLOCKED", "attention": true, "available": true}],
        "observedSessions": 2, "totalSessions": 2, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null});
    view.update(cx, |view, cx| {
        view.browser_state.home_agents = Some(serde_json::from_value(roster).unwrap());
        cx.notify();
    });
    draw(cx);
    let (name, agent) = (cx.debug_bounds(HOME_NAME), cx.debug_bounds(AGENT));
    assert!(agent.is_some());
    begin(&view, cx, Place::Home);
    assert_eq!(cx.debug_bounds(AGENT), agent);
    let (name, field) = (
        name.unwrap(),
        cx.debug_bounds("session-name-field").unwrap(),
    );
    assert_eq!((field.left(), field.right()), (name.left(), name.right()));
}
#[gpui::test]
fn a_name_that_cannot_be_used_says_why_and_keeps_the_field(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    for name in ["v2.1", "a:b", "-x", "notes", " ", "$x", "a\\b", "=y", ";"] {
        view.update_in(cx, |view, window, cx| {
            view.type_session_name(name, window, cx)
        });
        cx.simulate_keystrokes("enter");
        draw(cx);
        assert!(cx.debug_bounds("session-name-refused").is_some(), "{name}");
    }
    assert!(renames(&sent).is_empty());
    // Typing on ends the message.
    view.update_in(cx, |view, window, cx| {
        view.type_session_name("release", window, cx)
    });
    draw(cx);
    assert!(cx.debug_bounds("session-name-refused").is_none());
    cx.simulate_keystrokes("enter");
    assert_eq!(renames(&sent).len(), 1);
}
/// The old name stays, and a notice says of which session, also when the
/// person is at something else by then.
#[gpui::test]
fn a_name_that_the_daemon_refuses_says_so_wherever_the_person_is(cx: &mut TestAppContext) {
    const WHY: &str = "“api” wasn't renamed. Couldn't rename it.";
    for new_session in [false, true] {
        let (view, cx, _sent) = window(cx);
        begin(&view, cx, Place::Home);
        cx.simulate_input("release");
        draw(cx);
        if new_session {
            press(cx, "home-new-local-session");
        } else {
            cx.simulate_keystrokes("enter");
        }
        let why = RenamePhase::Failed("Couldn't rename it.".into());
        answer(&view, cx, "release", why);
        view.read_with(cx, |view, cx| {
            assert_eq!(view.said_of_session().as_deref(), Some(WHY));
            assert_eq!(view.renaming_to("fleet-a"), None);
            let now = cx.background_executor().now();
            assert_eq!(view.status_or_window_size_notice(now), WHY);
        });
        assert!(cx.debug_bounds("home-status-warning").is_some());
        // It goes by itself, and an old answer doesn't bring it back.
        cx.executor()
            .advance_clock(std::time::Duration::from_secs(13));
        draw(cx);
        assert!(cx.debug_bounds("home-status-warning").is_none());
    }
}
/// One rename at a time has an answer. A second name keeps its field, and
/// says so in the notice when the person left it.
#[gpui::test]
fn a_second_name_waits_for_the_first_answer(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    cx.simulate_input("release");
    cx.simulate_keystrokes("enter");
    assert_eq!(renames(&sent).len(), 1);
    begin(&view, cx, Place::Home);
    cx.simulate_input("other");
    cx.simulate_keystrokes("enter");
    draw(cx);
    assert!(cx.debug_bounds("session-name-refused").is_some());
    click(cx, point(px(900.), px(700.)), MouseButton::Left);
    assert!(!editing(&view, cx));
    assert!(renames(&sent).is_empty());
    assert!(
        view.read_with(cx, |view, _| view.said_of_session())
            .is_some()
    );
}
/// Someone else has the shown session open: whether that matters is up to the
/// daemon, and the command says so. Of another session nobody knows it.
#[gpui::test]
fn a_session_that_is_open_elsewhere_too_is_sent_as_such(cx: &mut TestAppContext) {
    for (shown, expected) in [("fleet-a", true), ("fleet-b", false)] {
        let (view, cx, sent) = window(cx);
        view.update(cx, |view, _| {
            view.browser_state.surface = browser::Surface::Workspace;
            view.browser_state.selected_session = Some(shown.into());
            view.browser_state.open_elsewhere = true;
        });
        begin(&view, cx, Place::Sidebar);
        cx.simulate_input("release");
        cx.simulate_keystrokes("enter");
        let elsewhere: Vec<_> = (sent.try_iter())
            .filter_map(|command| match command {
                browser::Command::RenameSession { elsewhere, .. } => Some(elsewhere),
                _ => None,
            })
            .collect();
        assert_eq!(elsewhere, [expected], "{shown}");
        assert!(!editing(&view, cx));
    }
}
/// What tmux can't have in a name is a "-" the moment it is typed.
#[gpui::test]
fn a_dot_and_a_colon_become_a_dash_while_typing(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    cx.simulate_input("v2.1:b");
    let typed = |view: &SnapshotView, cx: &App| match &view.session_edit {
        Some(SessionEdit {
            step: Step::Name { input, .. },
            ..
        }) => input.read(cx).text().to_owned(),
        _ => panic!("no field"),
    };
    assert_eq!(view.read_with(cx, typed), "v2-1-b");
    cx.simulate_keystrokes("enter");
    assert_eq!(renames(&sent), [("fleet-a".into(), "v2-1-b".into())]);
}
/// Return ends a character that is still being composed, not the name.
#[gpui::test]
fn a_name_that_is_being_composed_is_not_sent(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    begin(&view, cx, Place::Home);
    cx.update(|window, cx| {
        let input = match &view.read(cx).session_edit {
            Some(SessionEdit {
                step: Step::Name { input, .. },
                ..
            }) => input.clone(),
            _ => panic!("no field"),
        };
        input.update(cx, |input, cx| {
            input.replace_and_mark_text_in_range(None, "界", None, window, cx);
        });
    });
    cx.simulate_keystrokes("enter");
    assert!(renames(&sent).is_empty());
    assert!(editing(&view, cx));
}
#[gpui::test]
fn the_menu_works_from_the_keyboard(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    let menu = |cx: &mut VisualTestContext| {
        view.update(cx, |view, cx| {
            view.open_session_menu("fleet-a", Place::Home, None, cx);
        });
        draw(cx);
        let menu = cx.debug_bounds("session-menu").unwrap();
        let row = cx.debug_bounds(HOME_ROW).unwrap();
        assert!(menu.top() >= row.top() && menu.top() <= row.bottom() + px(8.));
    };
    menu(cx);
    cx.simulate_keystrokes("down enter");
    draw(cx);
    assert!(cx.debug_bounds("session-name-field").is_some());
    cx.simulate_keystrokes("escape");
    draw(cx);
    menu(cx);
    cx.simulate_keystrokes("escape");
    draw(cx);
    assert!(!editing(&view, cx));
    // The first entry opens the session.
    menu(cx);
    cx.simulate_keystrokes("enter");
    let opened = sent.try_iter().any(|command| {
        matches!(command, browser::Command::FleetSession { selection, .. } if selection == "open-fleet-a")
    });
    assert!(opened);
}
/// A click beside the menu closes it, and presses nothing under it.
#[gpui::test]
fn a_click_beside_the_menu_only_closes_it(cx: &mut TestAppContext) {
    let (view, cx, sent) = window(cx);
    let row = cx.debug_bounds(HOME_ROW).unwrap().center();
    click(cx, row, MouseButton::Right);
    let other = cx.debug_bounds("fleet-session-name-0-1").unwrap();
    let menu = cx.debug_bounds("session-menu").unwrap();
    assert!(!menu.contains(&other.center()), "the menu lies over it");
    click(cx, other.center(), MouseButton::Left);
    assert!(!editing(&view, cx));
    assert!(sent.try_iter().next().is_none());
}
/// The session ended elsewhere, or the window went to another list.
#[gpui::test]
fn the_field_goes_with_its_session(cx: &mut TestAppContext) {
    let (view, cx, _sent) = window(cx);
    for gone in [true, false] {
        begin(&view, cx, Place::Home);
        assert!(editing(&view, cx));
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            if gone {
                state.fleet.as_mut().unwrap().groups[0].sessions.remove(0);
            } else {
                view.browser_request += 1;
                state.request += 1;
            }
            view.apply_browser_state(Some(state), cx);
            view.browser_state.fleet = Some(fleet_for_test());
        });
        assert!(!editing(&view, cx));
    }
}
