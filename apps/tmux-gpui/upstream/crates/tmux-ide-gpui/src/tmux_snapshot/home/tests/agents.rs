use super::*;
fn roster() -> browser::home_agents::Roster {
    serde_json::from_value(serde_json::json!({"revision":4,"phase":"live","rows":[{"key":"session-two\u{0}agent","sessionId":"session-two","paneId":"pane-exact","name":"Same agent","sessionLabel":"Same name","status":"BLOCKED","attention":true,"available":true}],"observedSessions":2,"totalSessions":2,"truncatedSessions":0,"truncatedRows":0,"note":null})).unwrap()
}
/// The fleet session the agent runs in, so Home shows it on that row (#705).
fn fleet() -> browser::fleet::Fleet {
    serde_json::from_value(
        serde_json::json!({"omittedGroups":0,"groups":[{"id":"local",
        "label":"Local","state":"ready","conflict":false,"omittedSessions":0,"sessions":[
        {"id":"local-one","name":"Same name","paneCount":1,"sessionId":"session-one",
         "selection":"70500000-0000-4000-8000-000000000001"},
        {"id":"local-two","name":"Same name","paneCount":1,"sessionId":"session-two",
         "selection":"70500000-0000-4000-8000-000000000002"}]}]}),
    )
    .unwrap()
}
#[gpui::test]
fn rendered_agent_click_opens_exact_roster_identity(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view.browser_state.fleet = Some(fleet());
        view
    });
    cx.simulate_resize(size(px(1000.), px(900.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    // The agent sits on its own session's row, not on the same-named one.
    assert!(cx.debug_bounds("fleet-session-agent-0-0").is_none());
    let agent = cx.debug_bounds("fleet-session-agent-0-1").unwrap();
    let row = cx.debug_bounds("fleet-session-0-1").unwrap();
    assert!(row.contains(&agent.center()));
    receiver.try_iter().for_each(drop);
    cx.simulate_click(agent.center(), Modifiers::default());
    assert!(
        matches!(receiver.try_recv().unwrap(), browser::Command::OpenAgent { request:8,from_request:7,roster_revision:4,key } if key == "session-two\u{0}agent")
    );
    assert!(receiver.try_recv().is_err(), "the row's own click ran too");
    view.read_with(cx, |view, _| {
        assert!(view.frame.is_none());
        assert!(!view.browser_state.input_ready);
    });
}
#[gpui::test]
fn the_needs_input_pill_filters_the_table_to_waiting_sessions(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view.browser_state.fleet = Some(fleet());
        view
    });
    cx.simulate_resize(size(px(1000.), px(900.)));
    let painted = |cx: &mut VisualTestContext, key: &'static str| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        cx.debug_bounds(key).is_some()
    };
    let click = |cx: &mut VisualTestContext, key: &'static str| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let bounds = cx.debug_bounds(key).unwrap();
        cx.simulate_click(bounds.center(), Modifiers::default());
    };
    receiver.try_iter().for_each(drop);
    // Off: both sessions.
    assert!(painted(cx, "fleet-session-0-0") && painted(cx, "fleet-session-0-1"));
    // On: only the session whose agent waits, and the pill shows it is on.
    click(cx, "home-agents-attention-off");
    assert!(painted(cx, "home-agents-attention-on"));
    assert!(!painted(cx, "fleet-session-0-0"));
    assert!(painted(cx, "fleet-session-0-1"));
    // A second click shows them all again.
    click(cx, "home-agents-attention-on");
    assert!(painted(cx, "fleet-session-0-0") && painted(cx, "home-agents-attention-off"));
    // A left-list entry clears it too.
    click(cx, "home-agents-attention-off");
    click(cx, "home-nav-all");
    assert!(painted(cx, "fleet-session-0-0") && painted(cx, "home-agents-attention-off"));
    // The pill only filters: it sends nothing.
    assert!(receiver.try_recv().is_err());
    // No agent waiting: no pill, and a filter left on no longer narrows.
    cx.update(|window, cx| {
        view.update(cx, |v, _| {
            v.home_filter.as_mut().unwrap().waiting_only = true;
            let roster = v.browser_state.home_agents.as_mut().unwrap();
            roster.rows[0].attention = false;
            roster.rows[0].status = browser::home_agents::Status::Working;
        });
        window.draw(cx).clear(cx);
    });
    assert!(!painted(cx, "home-agents-attention-off") && !painted(cx, "home-agents-attention-on"));
    assert!(painted(cx, "fleet-session-0-0"));
}
#[gpui::test]
fn table_keys_act_on_the_row_the_needs_input_filter_shows(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        let mut fleet = fleet();
        fleet.preferences = Some(
            serde_json::from_value(serde_json::json!({"revision":4,"phase":"ready","error":null}))
                .unwrap(),
        );
        // Each row has its own favourite action, so F says which row it acted on.
        fleet.groups[0].sessions[0].favorite_action =
            Some("70500000-0000-4000-8000-0000000000f1".into());
        fleet.groups[0].sessions[1].favorite_action =
            Some("70500000-0000-4000-8000-0000000000f2".into());
        view.browser_state.fleet = Some(fleet);
        view
    });
    cx.simulate_resize(size(px(1000.), px(900.)));
    let painted = |cx: &mut VisualTestContext, key: &'static str| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        cx.debug_bounds(key).is_some()
    };
    receiver.try_iter().for_each(drop);
    // The pill's filter on: only session-two, whose agent waits, shows.
    assert!(painted(cx, "home-agents-attention-off"));
    let pill = cx.debug_bounds("home-agents-attention-off").unwrap();
    cx.simulate_click(pill.center(), Modifiers::default());
    assert!(!painted(cx, "fleet-session-0-0") && painted(cx, "fleet-session-0-1"));
    // The table takes the keyboard with no cursor yet.
    cx.update(|window, cx| {
        view.update(cx, |v, cx| {
            let controls = v.home_filter.as_mut().unwrap();
            controls.table_cursor = None;
            controls.fleet_table.clone().focus(window, cx);
        });
        window.draw(cx).clear(cx);
    });
    // F and Enter act on the row that shows, never on the hidden first row.
    cx.simulate_keystrokes("f");
    assert_eq!(
        serde_json::to_value(receiver.try_recv().unwrap()).unwrap(),
        serde_json::json!({"type":"fleet-preference","request":7,"revision":4,
            "action":"70500000-0000-4000-8000-0000000000f2","enabled":true})
    );
    cx.simulate_keystrokes("enter");
    assert!(matches!(
        receiver.try_recv().unwrap(),
        browser::Command::FleetSession { selection, .. }
            if selection == "70500000-0000-4000-8000-000000000002"
    ));
    assert!(receiver.try_recv().is_err());
}
/// Where Home's header is tight, the field drops its key before it cuts its
/// words.
#[gpui::test]
fn browse_sessions_keeps_its_words_before_its_key(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (_view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.sidebar_hidden = true;
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view.browser_state.fleet = Some(fleet());
        view
    });
    let mut whole = None;
    let mut dropped = false;
    for width in (640..=1400).rev().step_by(20) {
        cx.simulate_resize(size(px(width as f32), px(600.)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let field = cx.debug_bounds("home-browse").unwrap();
        let words = cx.debug_bounds("home-browse-words").unwrap();
        let key = cx.debug_bounds("home-browse-key").unwrap();
        let whole = *whole.get_or_insert(words.size);
        // Beside the words and whole, or on a line that isn't shown.
        let beside = key.left() >= words.right() && key.right() < field.right();
        assert!(beside || key.top() >= field.bottom(), "{width}: {key:?}");
        dropped |= !beside;
        if beside {
            assert_eq!(words.size, whole, "{width}");
        }
    }
    assert!(dropped, "the smallest window has no room for both");
}
#[gpui::test]
fn the_list_keys_clear_the_needs_input_filter(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view.browser_state.fleet = Some(fleet());
        view
    });
    cx.simulate_resize(size(px(1000.), px(900.)));
    let waiting_only = |cx: &mut VisualTestContext| {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        view.read_with(cx, |v, _| v.home_filter.as_ref().unwrap().waiting_only)
    };
    for key in ["]", "["] {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let pill = cx.debug_bounds("home-agents-attention-off").unwrap();
        cx.simulate_click(pill.center(), Modifiers::default());
        assert!(waiting_only(cx), "the pill turned the filter on");
        // Like a click on a left-list entry, [ and ] show every row again.
        cx.update(|window, cx| {
            view.update(cx, |v, cx| {
                v.home_filter
                    .as_ref()
                    .unwrap()
                    .fleet_nav
                    .clone()
                    .focus(window, cx)
            })
        });
        cx.simulate_keystrokes(key);
        assert!(!waiting_only(cx), "{key} left the filter on");
    }
}
#[gpui::test]
fn agent_dispatch_rejects_changed_revision_unavailable_and_disconnected(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view
    });
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.home_agent_select(7, 3, "session-two\u{0}agent", window, cx);
            view.browser_state.home_agents.as_mut().unwrap().rows[0].available = false;
            view.home_agent_select(7, 4, "session-two\u{0}agent", window, cx);
            view.browser_state.home_agents.as_mut().unwrap().rows[0].available = true;
            view.browser_state.surface = browser::Surface::Workspace;
            view.home_agent_select(7, 4, "session-two\0agent", window, cx);
            view.browser_state.surface = browser::Surface::Home;
            view.browser_commands = None;
            view.home_agent_select(7, 4, "session-two\u{0}agent", window, cx);
            assert_eq!(view.browser_request, 7);
        })
    });
    assert!(receiver.try_recv().is_err());
}
/// Three agents on one session: two chips side by side, then "+1" (#746).
#[gpui::test]
fn a_session_shows_two_agent_chips_on_one_row(cx: &mut TestAppContext) {
    let agent = |n: u32, status: &str| {
        serde_json::json!({"key": format!("session-two\u{0}agent-{n}"), "sessionId": "session-two",
            "paneId": format!("pane-{n}"), "name": format!("Agent {n}"), "sessionLabel": "Same name",
            "status": status, "attention": false, "available": true})
    };
    let roster: browser::home_agents::Roster = serde_json::from_value(serde_json::json!({
        "revision": 4, "phase": "live",
        "rows": [agent(1, "IDLE"), agent(2, "DONE"), agent(3, "IDLE")],
        "observedSessions": 2, "totalSessions": 2, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null}))
    .unwrap();
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (_view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster);
        view.browser_state.fleet = Some(fleet());
        view
    });
    cx.simulate_resize(size(px(1440.), px(900.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let row = cx.debug_bounds("fleet-session-0-1").unwrap();
    assert_eq!(row.size.height, px(36.));
    let first = cx.debug_bounds("fleet-session-agent-0-1").unwrap();
    let second = cx.debug_bounds("fleet-session-agent-0-1-1").unwrap();
    assert!(cx.debug_bounds("fleet-session-agent-0-1-2").is_none());
    assert_eq!(first.size.height, px(22.));
    assert!(second.left() > first.right());
    assert!(row.contains(&second.center()));
}
/// The table is the mockup's 1024 pt wide when the window has the room.
#[gpui::test]
fn the_table_is_the_mockups_width(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (_view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.fleet = Some(fleet());
        view
    });
    cx.simulate_resize(size(px(1600.), px(900.)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let column = cx.debug_bounds("home-fleet-column").unwrap();
    assert_eq!(column.size.width, px(1024.));
}

/// #1028: the header's empty parts move the window; its controls only act.
#[gpui::test]
fn homes_header_moves_the_window_but_its_controls_do_not(cx: &mut TestAppContext) {
    use crate::titlebar::{PRESSES, Press};
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = catalog_view(window, cx, sender);
        view.browser_state.request = 7;
        view.browser_state.home_agents = Some(roster());
        view.browser_state.fleet = Some(fleet());
        view
    });
    let press = |cx: &mut VisualTestContext, at: Point<Pixels>, clicks: usize| {
        PRESSES.with(|p| p.borrow_mut().clear());
        cx.simulate_event(MouseDownEvent {
            button: MouseButton::Left,
            position: at,
            modifiers: Modifiers::default(),
            click_count: clicks,
            first_mouse: false,
        });
        PRESSES.with(|p| p.borrow_mut().drain(..).collect::<Vec<_>>())
    };
    for hidden in [false, true] {
        cx.simulate_resize(size(px(1200.), px(700.)));
        cx.update(|window, cx| {
            view.update(cx, |view, _| view.sidebar_hidden = hidden);
            window.draw(cx).clear(cx);
        });
        let header = cx.debug_bounds("home-header").unwrap();
        let title = cx.debug_bounds("home-title").unwrap();
        let pill = cx.debug_bounds("home-agents-attention-off").unwrap();
        let refresh = cx.debug_bounds("tmux-home-refresh").unwrap();
        let y = header.center().y;
        for (name, at) in [
            // Past the sidebar's resize handle.
            ("left", point(header.left() + px(12.), y)),
            ("title", title.center()),
            ("middle", point((pill.right() + refresh.left()) / 2., y)),
            ("bottom", point(title.right(), header.bottom() - px(2.))),
        ] {
            assert_eq!(press(cx, at, 1), [Press::Move], "{name}, hidden {hidden}");
            assert_eq!(press(cx, at, 2), [Press::DoubleClick], "{name}");
        }
        for control in [
            "home-browse",
            "home-agents-attention-off",
            "tmux-home-refresh",
            "home-new-local-session",
        ] {
            let at = cx.debug_bounds(control).unwrap().center();
            assert!(press(cx, at, 1).is_empty(), "{control} moved the window");
        }
    }
}
