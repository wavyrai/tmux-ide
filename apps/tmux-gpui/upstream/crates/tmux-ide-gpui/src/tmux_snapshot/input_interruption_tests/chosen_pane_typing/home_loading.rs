//! #1023: a session on another machine shows Home while that machine's
//! sessions load. What is typed there is for the session.
use super::*;

/// Home while the chosen session's machine loads its sessions.
fn loading(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    read(view, cx, |view| browser::State {
        request: view.browser_request,
        surface: browser::Surface::Home,
        home_phase: browser::HomePhase::Loading,
        presence_revision: 1,
        ..Default::default()
    })
}
/// Chooses a session from Home, as [`loading`] then shows it.
fn choose_elsewhere(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    on_home(view, cx);
    choose(view, cx, Selection::Session("session".into()));
}

/// A session of another machine: its Home loads first. Keys typed there are
/// for the session too, the first key or not.
#[gpui::test]
fn keys_typed_while_another_machine_loads_reach_the_session(cx: &mut TestAppContext) {
    for first in ["", "r"] {
        let (view, receiver, cx) = open(cx);
        choose_elsewhere(&view, cx);
        receiver.try_iter().for_each(drop);
        if !first.is_empty() {
            cx.simulate_keystrokes(first);
        }
        let state = loading(&view, cx);
        publish(&view, cx, state);
        cx.simulate_keystrokes("m enter");
        assert_eq!(typed(&receiver), []);
        let state = catalog(&view, cx);
        publish(&view, cx, state);
        cx.simulate_keystrokes("x");
        let state = up(&view, cx, FAR);
        publish(&view, cx, state);
        let keys: Vec<_> = [first, "m", "Enter", "x"]
            .into_iter()
            .filter(|key| !key.is_empty())
            .collect();
        assert_eq!(typed(&receiver), all(FAR, &keys));
    }
}

/// `state` with a machine and an agent list on Home, as while the saved
/// machine is verified.
fn with_fleet(state: browser::State) -> browser::State {
    browser::State {
        fleet: serde_json::from_value(serde_json::json!({
            "preferences": {"revision": 1, "phase": "ready", "error": null}, "omittedGroups": 0,
            "groups": [{"id": "local", "label": "Local", "state": "ready", "conflict": false,
                "collapsed": false, "collapseAction": null, "omittedSessions": 0,
                "omittedServers": 0, "servers": [], "sessions": []}]}))
        .unwrap(),
        home_agents: serde_json::from_value(serde_json::json!({
            "revision": 1, "phase": "live", "observedSessions": 1, "totalSessions": 1,
            "truncatedSessions": 0, "truncatedRows": 0, "note": null, "rows": []}))
        .unwrap(),
        ..state
    }
}

/// While the saved machine is verified, Home still lists the fleet and its
/// agents. `[` and `]`, R and M are Home's own keys there, but not for someone
/// typing for the session: every key arrives, and Home's filter stays.
#[gpui::test]
fn home_leaves_its_own_keys_to_the_session_being_opened(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose_elsewhere(&view, cx);
    receiver.try_iter().for_each(drop);
    let state = with_fleet(loading(&view, cx));
    publish(&view, cx, state);
    let filter = read(&view, cx, SnapshotView::home_fleet_view);
    cx.simulate_keystrokes("a [ b ] r m / f d 1 tab space enter escape backspace up shift-tab");
    cx.simulate_keystrokes("left delete ctrl-c alt-up");
    assert!(read(&view, cx, SnapshotView::home_fleet_view) == filter);
    // With the keyboard on Home's own list, the same keys are Home's.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let list = view.home_filter.as_ref().unwrap().fleet_nav.clone();
            list.focus(window, cx);
        });
    });
    cx.simulate_keystrokes("]");
    assert!(read(&view, cx, SnapshotView::home_fleet_view) != filter);
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    let keys = [
        "a", "[", "b", "]", "r", "m", "/", "f", "d", "1", "Tab", " ", "Enter", "Escape", "BSpace",
        "Up", "S-Tab", "Left", "DC", "C-c",
    ];
    assert_eq!(typed(&receiver), all(FAR, &keys));
}

/// Loading takes longer than keys are held. A burst begun there is refused to
/// its end, whenever the pane comes up; the notice shows with the terminal.
#[gpui::test]
fn a_burst_begun_on_a_slow_home_is_refused_to_its_end(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose_elsewhere(&view, cx);
    receiver.try_iter().for_each(drop);
    let state = loading(&view, cx);
    publish(&view, cx, state);
    cx.simulate_keystrokes("r");
    cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
    tick(&view, cx);
    cx.simulate_keystrokes("m");
    assert!(read(&view, cx, |view| view.input_interrupted));
    pause(&view, cx, OVER * 4);
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert!(read(&view, cx, |view| view
        .status_line()
        .contains("Not sent")));
    cx.simulate_keystrokes("x enter");
    assert_eq!(typed(&receiver), [], "the end of the burst was sent");
    pause(&view, cx, OVER);
    cx.simulate_keystrokes("l");
    assert_eq!(typed(&receiver), [(FAR.into(), None, "l".into())]);
}

/// Nothing is typed until the pane is up, however long that takes: the first
/// key then goes straight in, on another machine's session and on a pane.
/// Meanwhile nothing keeps the window's loop running.
#[gpui::test]
fn typing_starts_at_once_when_nothing_was_typed_before(cx: &mut TestAppContext) {
    for session in [true, false] {
        let (view, receiver, cx) = open(cx);
        let waiting = if session {
            choose_elsewhere(&view, cx);
            loading(&view, cx)
        } else {
            choose(&view, cx, Selection::Pane(FAR.into()));
            opening(&view, cx)
        };
        publish(&view, cx, waiting.clone());
        let now = cx.executor().now();
        // The one deadline is the window-size notice's, 1 s from its frame.
        let next = read(&view, cx, |view| view.tick_next(now));
        let polls = matches!(next, Next::At(at) if at < now + OVER / 2);
        assert!(!polls, "an unused hold keeps the loop running");
        // Longer than any hold lasts.
        cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
        publish(&view, cx, waiting);
        if session {
            let state = catalog(&view, cx);
            publish(&view, cx, state);
        }
        let state = up(&view, cx, FAR);
        publish(&view, cx, state);
        receiver.try_iter().for_each(drop);
        cx.simulate_keystrokes("l enter");
        let plain = |key: &str| (FAR.to_owned(), None, key.to_owned());
        assert_eq!(typed(&receiver), [plain("l"), plain("Enter")]);
    }
}

/// The first key comes after a long wait: it is still held in full, and the
/// limit counts from it.
#[gpui::test]
fn the_limit_counts_from_the_first_key(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose_elsewhere(&view, cx);
    receiver.try_iter().for_each(drop);
    let state = loading(&view, cx);
    publish(&view, cx, state);
    cx.update(|_, cx| view.update(cx, |view, _| view.age_pending_input()));
    cx.simulate_keystrokes("l s");
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert_eq!(typed(&receiver), all(FAR, &["l", "s"]));
}

/// Home's own keys are Home's: when it was chosen, after a failed load, and
/// when it shows after a pane was chosen.
#[gpui::test]
fn home_takes_no_typing_when_no_session_is_on_its_way(cx: &mut TestAppContext) {
    let (view, _receiver, cx) = open(cx);
    on_home(&view, cx);
    let state = loading(&view, cx);
    publish(&view, cx, state);
    assert!(!read(&view, cx, SnapshotView::home_takes_typing));
    assert!(!read(&view, cx, |view| view.input_interrupted));
    choose(&view, cx, Selection::Session("session".into()));
    let mut state = loading(&view, cx);
    state.home_phase = browser::HomePhase::Unavailable;
    publish(&view, cx, state);
    assert!(!read(&view, cx, SnapshotView::home_takes_typing));
    choose(&view, cx, Selection::Pane(FAR.into()));
    let state = loading(&view, cx);
    publish(&view, cx, state);
    assert!(!read(&view, cx, SnapshotView::home_takes_typing));
    // Nor does the hold of a pane outlive its window.
    let (view, _receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    assert!(read(&view, cx, |view| view.pending_input.is_some()));
    let state = browser::State {
        selected_session: Some("session".into()),
        ..loading(&view, cx)
    };
    publish(&view, cx, state);
    assert!(read(&view, cx, |view| view.pending_input.is_none()));
}

/// A visited session of another machine, chosen from history: no hold starts
/// with it, so what is typed while Home loads is refused to its end. Without
/// any typing there the first key goes straight in.
#[gpui::test]
fn typing_while_a_visited_session_loads_is_refused_to_its_end(cx: &mut TestAppContext) {
    for typed_on_home in [true, false] {
        let (view, receiver, cx) = open(cx);
        cx.update(|_, cx| {
            view.update(cx, |view, _| {
                view.browser_request += 1;
                view.typing.opens(view.browser_request);
            });
        });
        let state = loading(&view, cx);
        publish(&view, cx, state);
        if typed_on_home {
            cx.simulate_keystrokes("r m");
        }
        let state = up(&view, cx, FAR);
        publish(&view, cx, state);
        cx.simulate_keystrokes("x");
        assert_eq!(typed(&receiver).len(), usize::from(!typed_on_home));
    }
}

/// The app's own function keys act on Home as they do in a pane, and are
/// never part of what is sent. One that opens something over Home ends the
/// typing for the session: none of it is sent.
#[gpui::test]
fn the_apps_function_keys_are_not_typed_for_the_session(cx: &mut TestAppContext) {
    for opens_over in [false, true] {
        let (view, receiver, cx) = open(cx);
        choose_elsewhere(&view, cx);
        receiver.try_iter().for_each(drop);
        let state = with_fleet(loading(&view, cx));
        publish(&view, cx, state);
        cx.simulate_keystrokes("a");
        let hidden = read(&view, cx, |view| view.sidebar_hidden);
        cx.simulate_keystrokes("f10");
        assert_ne!(read(&view, cx, |view| view.sidebar_hidden), hidden);
        if opens_over {
            cx.simulate_keystrokes("f6");
            assert!(read(&view, cx, |view| view.picker.is_some()));
            tick(&view, cx);
            cx.simulate_keystrokes("escape");
        }
        cx.simulate_keystrokes("b");
        let state = up(&view, cx, FAR);
        publish(&view, cx, state);
        // Without a click, too, typing works again.
        if opens_over {
            assert_eq!(typed(&receiver), []);
            pause(&view, cx, OVER);
            assert!(!read(&view, cx, |view| view.input_interrupted));
        }
        let expected = if opens_over {
            vec![]
        } else {
            all(FAR, &["a", "b"])
        };
        assert_eq!(typed(&receiver), expected, "opens_over: {opens_over}");
    }
}

/// Every way a chosen session ends without its pane: the hold ends with it,
/// used or not, nothing is sent, and Home's keys are Home's again.
#[gpui::test]
fn a_session_that_does_not_open_gives_home_its_keys_back(cx: &mut TestAppContext) {
    use browser::{HomePhase, Surface};
    let home = |state: browser::State, home_phase, notice: Option<&str>| browser::State {
        home_phase,
        home_notice: notice.map(str::to_owned),
        ..with_fleet(state)
    };
    // What the catalog answers with, and whether the session's workspace
    // showed before it.
    let ways = [
        (
            "the load failed or was refused",
            HomePhase::Unavailable,
            None,
            false,
        ),
        (
            "refused with a notice",
            HomePhase::Live,
            Some("too many panes"),
            false,
        ),
        ("listed without it", HomePhase::Live, None, false),
        (
            "opened, then refused, first answer",
            HomePhase::Loading,
            None,
            true,
        ),
        (
            "opened, then refused, not seen",
            HomePhase::Loading,
            Some("too many"),
            false,
        ),
        ("opened, then gone", HomePhase::Live, Some("ended"), true),
    ];
    for (way, phase, notice, opened) in ways {
        for used in [false, true] {
            let label = format!("{way}, typed: {used}");
            let (view, receiver, cx) = open(cx);
            choose_elsewhere(&view, cx);
            receiver.try_iter().for_each(drop);
            let state = loading(&view, cx);
            publish(&view, cx, state);
            if used {
                cx.simulate_keystrokes("r m");
            }
            if opened {
                let mut state = catalog(&view, cx);
                state.session_catalog_complete = false;
                assert_eq!(state.surface, Surface::Workspace);
                publish(&view, cx, state);
            }
            assert!(
                read(&view, cx, |view| view.pending_input.is_some()),
                "{label}"
            );
            let state = home(loading(&view, cx), phase, notice);
            publish(&view, cx, state);
            assert!(
                read(&view, cx, |view| view.pending_input.is_none()),
                "{label}"
            );
            let filter = read(&view, cx, SnapshotView::home_fleet_view);
            cx.simulate_keystrokes("]");
            assert!(
                read(&view, cx, SnapshotView::home_fleet_view) != filter,
                "{label}"
            );
            let focused = |view: &Entity<SnapshotView>, cx: &mut VisualTestContext| {
                cx.update(|window, cx| view.read(cx).terminal_focus.is_focused(window))
            };
            assert!(focused(&view, cx), "{label}");
            cx.simulate_keystrokes("tab");
            assert!(!focused(&view, cx), "{label}: Tab was taken");
            assert_eq!(typed(&receiver), [], "{label}");
        }
    }
}

/// The bridge to the catalog is gone: nothing can open, so nothing is taken.
#[gpui::test]
fn home_takes_no_typing_without_a_connection(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    choose_elsewhere(&view, cx);
    receiver.try_iter().for_each(drop);
    let state = loading(&view, cx);
    publish(&view, cx, state);
    cx.simulate_keystrokes("a");
    cx.update(|_, cx| view.update(cx, |view, cx| view.apply_browser_state(None, cx)));
    assert!(!read(&view, cx, SnapshotView::home_takes_typing));
    assert!(read(&view, cx, |view| view.pending_input.is_none()));
    assert_eq!(typed(&receiver), []);
}
