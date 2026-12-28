use super::*;

fn fleet() -> browser::fleet::Fleet {
    serde_json::from_value(serde_json::json!({
        "groups": [{"id":"local", "label":"This Mac", "state":"ready", "conflict":false,
            "sessions":[], "omittedSessions":0, "servers":[{"id":"server-local", "label":"Default",
            "state":"online", "generation":"generation-a", "selection":"opaque-local-server"}]}],
        "omittedGroups":0
    }))
    .unwrap()
}

fn local(token: &str) -> NewSessionFrom {
    NewSessionFrom::Server(token.into())
}
/// "New session" is this Mac's, whatever machine Home shows, and the loop
/// goes there itself.
#[gpui::test]
fn the_top_rows_button_starts_one_on_this_mac(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.fleet = Some(fleet());
        view.browser_state.selected_server = Some(browser::fleet::SelectedServer {
            machine_id: "remote".into(),
            machine_label: "Remote".into(),
            server_id: "server-remote".into(),
            generation: "remote-generation".into(),
            label: "Default".into(),
        });
        view
    });
    draw(cx);
    receiver.try_iter().for_each(drop);
    let add = cx.debug_bounds("application-new-session").unwrap();
    cx.simulate_click(add.center(), Modifiers::default());
    cx.simulate_click(add.center(), Modifiers::default());
    assert_eq!(asked(&receiver), [(1, local("opaque-local-server"))]);
    view.read_with(cx, |view, _| assert!(!view.local_session_available()));
}
/// From an open session: the window leaves it at once and says what it does.
#[gpui::test]
fn from_an_open_session_the_window_says_that_it_creates_one(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.fleet = Some(fleet());
        view.browser_state.surface = browser::Surface::Workspace;
        view
    });
    draw(cx);
    receiver.try_iter().for_each(drop);
    click(cx, "application-new-session");
    assert_eq!(asked(&receiver), [(1, local("opaque-local-server"))]);
    view.read_with(cx, |view, _| {
        assert_eq!(view.browser_state.status, "Creating session…");
        assert!(!view.browser_state.input_ready);
        assert!(view.frame.is_none());
    });
}
#[gpui::test]
fn local_creation_refuses_unavailable_and_stale_authority(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.fleet = Some(fleet());
        view
    });
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_local_session(99, window, cx);
            assert_eq!(view.browser_request, 0);
            view.browser_state.fleet.as_mut().unwrap().groups[0].conflict = true;
            view.open_local_session(0, window, cx);
            assert!(!view.local_session_available());
        })
    });
    assert!(asked(&receiver).is_empty());
}
/// Without a tmux server the service's offer is taken, once.
#[gpui::test]
fn first_local_session_takes_the_offer_once(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let offer = |action: &str| {
        Some(browser::local_session::Capability {
            action: action.into(),
        })
    };
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.local_session_create = offer("one");
        view
    });
    receiver.try_iter().for_each(drop);
    let press = |cx: &mut VisualTestContext, request| {
        cx.update(|window, cx| {
            view.update(cx, |v, cx| v.open_local_session(request, window, cx));
        });
        let taken = receiver.try_iter().filter_map(|command| match command {
            browser::Command::CreateLocalSession { request: 0, action } => Some(action),
            _ => None,
        });
        taken.collect::<Vec<_>>()
    };
    assert!(press(cx, 99).is_empty());
    assert_eq!(press(cx, 0), ["one"]);
    assert!(press(cx, 0).is_empty(), "a second click took it again");
    // It failed, and another offer came: "Try again" takes that one.
    view.update(cx, |view, cx| {
        view.browser_state.local_session_create = offer("two");
        phase(view, browser::CreatePhase::Failed, Some("Couldn't."));
        view.refresh_new_session();
        cx.notify();
    });
    draw(cx);
    receiver.try_iter().for_each(drop);
    click(cx, "new-session-again");
    let taken = receiver.try_iter().any(|command| {
        matches!(command, browser::Command::CreateLocalSession { action, .. } if action == "two")
    });
    assert!(taken);
}
/// The clicked button says so in its own place, and no row of the list moves.
#[gpui::test]
fn creating_shows_in_the_clicked_button_and_nothing_moves(cx: &mut TestAppContext) {
    for (failed, offered) in [(false, false), (false, true), (true, false)] {
        let (sender, receiver) = mpsc::sync_channel(64);
        let (view, cx) = cx.add_window_view(|window, cx| {
            let mut view = make_view(window, cx, sender);
            view.browser_state.fleet = Some(crate::tmux_snapshot::session_edit::fleet_for_test());
            view.browser_state.create_session = None;
            view.browser_state.selected_server = Some(browser::fleet::SelectedServer {
                machine_id: "local".into(),
                machine_label: "This Mac".into(),
                server_id: "server-local".into(),
                generation: "generation-a".into(),
                label: "Default".into(),
            });
            if offered {
                phase(&mut view, browser::CreatePhase::Idle, None);
            }
            if failed {
                phase(&mut view, browser::CreatePhase::Failed, Some("Couldn't."));
            }
            view
        });
        cx.simulate_resize(size(px(1200.), px(800.)));
        draw(cx);
        receiver.try_iter().for_each(drop);
        let button = match failed {
            true => "new-session-again",
            false => "home-new-local-session",
        };
        let clicked = cx.debug_bounds(button).unwrap();
        let row = cx.debug_bounds("fleet-session-0-0").unwrap();
        click(cx, button);
        assert_eq!(asked(&receiver).len(), 1);
        for _ in 0..2 {
            assert_eq!(cx.debug_bounds("new-session-creating"), Some(clicked));
            assert_eq!(cx.debug_bounds("fleet-session-0-0"), Some(row));
            assert_eq!(cx.debug_bounds("new-session-failed").is_some(), failed);
            // The loop says the same.
            view.update(cx, |view, cx| {
                let mut state = view.browser_state.clone();
                state.request = view.browser_request;
                view.apply_browser_state(Some(state), cx);
            });
            draw(cx);
        }
    }
}
