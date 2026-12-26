//! #1022: a switch to another window of the open session moves no row of the
//! sidebar. The states are the catalog's own, passed through the terminal
//! loop's preview of the old window, as the window gets them.
use super::*;
use crate::tmux_snapshot::{
    browser_native_transition::{Transition, adopt},
    browser_ui::sidebar,
    display_frame::DisplayFrame,
};

/// What a row draws, but not whether it is selected, and where it leads. An
/// agent's row leads nowhere while the old window is up.
fn drawn(state: &State) -> Vec<String> {
    (sidebar::rows(state).iter())
        .map(|row| {
            format!(
                "{} | {:?} | {:?} | {:?} | {:?} | {:?} | {:?} | {:?}",
                row.label,
                row.kind,
                row.icon,
                row.aside,
                row.pane,
                row.agent,
                row.words,
                row.target.as_ref().filter(|_| row.agent.is_none()),
            )
        })
        .collect()
}
fn selected(state: &State) -> Vec<String> {
    (sidebar::rows(state).into_iter())
        .filter(|row| row.selected && row.kind != sidebar::Kind::Heading)
        .map(|row| row.label)
        .collect()
}
fn paint(state: &mut State) {
    state.frame = Some(DisplayFrame::Native(Arc::new(
        crate::terminal_painter::NativeFrame {
            rows: Vec::new(),
            width: 80,
            height: 24,
            cursor: None,
            resting: Vec::new(),
        },
    )));
    state.input_ready = true;
    state.status = "Connected".into();
}
fn catalogs(events: &mpsc::Receiver<Incoming>) -> Vec<State> {
    (events.try_iter())
        .filter_map(|event| match event {
            Incoming::Catalog(mut state) => {
                // As the catalog does with a roster it has read
                // (`republish_kept_agents`): the rows go on, for this request.
                if let Some(agents) = &mut state.workspace_fleet_agents {
                    agents.request = state.request;
                }
                Some(*state)
            }
            _ => None,
        })
        .collect()
}
/// The stream shows its window and takes input.
fn ready(local: &mut Local) {
    let route = local.active.as_ref().unwrap();
    let command = Command::NativeTerminalReady {
        version: 1,
        id: route.id.clone(),
        request: route.request,
        pane: local.state.selected_pane.clone().unwrap(),
        live_session_id: route.target.live.clone(),
        generation: route.target.scope.generation.clone(),
        presence_revision: local.presence_revision,
        input_ready: true,
        coherent: true,
    };
    local.command(command).unwrap();
}
fn agents(session: &str) -> home_agents::WorkspaceRoster {
    serde_json::from_value(serde_json::json!({"sessionId":session,"revision":4,"phase":"live","rows":[{"key":"agent-a","sessionId":session,"paneId":"pane.p1","name":"Reviewer","sessionLabel":"small","harness":"codex","status":"WORKING","attention":false,"available":true}],"observedSessions":1,"totalSessions":1,"truncatedSessions":0,"truncatedRows":0,"note":null})).unwrap()
}
fn fleet_agents() -> crate::tmux_snapshot::workspace_fleet_agents::Publication {
    serde_json::from_value(serde_json::json!({"request":4,"scope":2,"revision":4,"phase":"live","selectedKey":null,"observedSessions":2,"totalSessions":2,"truncatedSessions":0,"truncatedRows":0,"note":null,"rows":[
        {"key":"agent-a","sessionId":live(SMALL),"paneId":"pane.p1","name":"Reviewer","sessionLabel":"small","machineLabel":"Local","serverLabel":"Test","harness":"codex","status":"WORKING","attention":false,"available":true},
        {"key":"agent-b","sessionId":live(BIG),"paneId":"pane.p9","name":"Writer","sessionLabel":"big","machineLabel":"Local","serverLabel":"Test","harness":"codex","status":"BLOCKED","attention":true,"available":true}
    ]})).unwrap()
}
/// A whole session of 20 panes in two windows, open on the first.
fn whole() -> Vec<Layout> {
    let mut layouts = all_layouts();
    layouts.truncate(2);
    layouts
}
fn at_rest() -> (Local, mpsc::Receiver<Incoming>, State) {
    let (mut local, events) = loaded(3);
    local.open(4, key(&local, SMALL), None).unwrap();
    answer(&mut local, 20);
    issue(&mut local);
    local.state.workspace_agents = Some(agents(&live(SMALL)));
    let mut fleet = fleet_agents();
    // One is listed under its own session's heading, the other is not.
    let ServerScope {
        server_id,
        generation,
    } = local.targets[&live(SMALL)].scope.clone();
    let scope = crate::tmux_snapshot::workspace_fleet_agents::SessionScope {
        machine: "local".into(),
        server: server_id,
        generation,
        session: live(BIG),
    };
    fleet.sessions.insert("agent-b".into(), scope);
    local.state.workspace_fleet_agents = Some(fleet);
    drain(&events);
    notice(&mut local, whole(), None);
    ready(&mut local);
    let mut state = catalogs(&events).pop().unwrap();
    paint(&mut state);
    (local, events, state)
}

#[test]
fn a_window_switch_moves_no_sidebar_row() {
    let (mut local, events, mut state) = at_rest();
    let before = drawn(&state);
    assert_eq!(selected(&state), [name("pane.p0")]);
    assert_eq!(
        before.iter().filter(|row| row.contains("Heading")).count(),
        3,
        "one heading per session: {before:#?}"
    );
    assert!(before.iter().any(|row| row.starts_with("Reviewer")));

    // The loop takes the choice: the old stream goes, the old window stays.
    let mut transition = Transition::default();
    let request = state.request + 1;
    transition.begin(&state, request, Some("pane.p13"), 0);
    state.frame = None;
    state.input_ready = false;
    let labels = |rows: &[String]| -> Vec<String> {
        (rows.iter())
            .map(|row| row.split(" | ").next().unwrap().to_owned())
            .collect()
    };
    let waiting = sidebar::pane_row::waiting_agents(&state);
    assert_eq!(waiting, 1);
    let check = |what: &str, shown: &State| {
        let rows = drawn(shown);
        assert_eq!(labels(&rows), labels(&before), "{what}");
        for (now, then) in rows.iter().zip(&before) {
            assert_eq!(now, then, "{what}");
        }
        assert_eq!(sidebar::pane_row::waiting_agents(shown), waiting, "{what}");
        let leads = (sidebar::rows(shown).into_iter())
            .any(|row| matches!(row.target, Some(sidebar::Target::FleetAgent { .. })));
        assert_eq!(
            leads, !shown.retained_preview,
            "{what}: agent rows lead somewhere"
        );
        assert_eq!(selected(shown), [name("pane.p13")], "{what}");
    };
    check("the click", &transition.publication(&state, true, 1));
    // Every state the catalog sends until the new stream is asked for.
    choose(&mut local, "pane.p13");
    let opening = catalogs(&events);
    answer(&mut local, 20);
    issue(&mut local);
    let issued = catalogs(&events);
    assert!(!opening.is_empty() && !issued.is_empty());
    for next in opening.into_iter().chain(issued) {
        adopt(&mut state, next);
        let shown = transition.publication(&state, true, 50);
        assert!(shown.retained_preview, "the old window went early");
        check("the old window is still up", &shown);
    }
    // The new window is up before the catalog hears that it is.
    paint(&mut state);
    let shown = transition.publication(&state, true, 80);
    assert!(!shown.retained_preview);
    check("the new window's first frame", &shown);
    notice(&mut local, whole(), None);
    ready(&mut local);
    for next in catalogs(&events) {
        adopt(&mut state, next);
        paint(&mut state);
        check("at rest", &transition.publication(&state, true, 90));
    }
}

/// The preview draws the session's own agents and a chat no agent stands for
/// yet, but not a roster that was not drawn before either.
#[test]
fn the_old_windows_preview_draws_what_the_state_lists() {
    let (_local, _events, mut state) = at_rest();
    let preview = |state: &State| {
        let mut transition = Transition::default();
        transition.begin(state, state.request + 1, Some("pane.p13"), 0);
        let mut opening = state.clone();
        opening.frame = None;
        opening.status = "Opening terminal".into();
        let shown = transition.publication(&opening, true, 1);
        assert!(shown.retained_preview);
        assert!(shown.workspace_agents.is_none() && shown.workspace_fleet_agents.is_none());
        assert!(shown.chat_panes.is_empty());
        shown
    };
    state.workspace_fleet_agents = None;
    let badge = serde_json::json!({"chatId":"chat_one","harness":"claude-code"});
    let badge = serde_json::from_value(badge).unwrap();
    state.chat_panes.insert("pane.p2".into(), badge);
    let rows = drawn(&state);
    assert!(rows.iter().any(|row| row.starts_with("Reviewer")));
    assert!(rows.iter().any(|row| row.starts_with("Chat · ")));
    assert_eq!(drawn(&preview(&state)), rows);
    // A roster of another request is not drawn, before or now.
    let mut stale = fleet_agents();
    stale.request = state.request + 7;
    state.workspace_fleet_agents = Some(stale);
    assert_eq!(drawn(&state), rows);
    assert_eq!(drawn(&preview(&state)), rows);
    // Whether the agents are last known is carried too.
    state.agents_last_known = true;
    assert!(preview(&state).agents_last_known);
}

/// What really changed shows at once, old window or not.
#[test]
fn a_session_or_machine_that_went_away_leaves_the_sidebar_during_a_switch() {
    let (mut local, events, mut state) = at_rest();
    let mut transition = Transition::default();
    transition.begin(&state, state.request + 1, Some("pane.p13"), 0);
    choose(&mut local, "pane.p13");
    adopt(&mut state, catalogs(&events).pop().unwrap());
    // The fleet no longer lists the session.
    for group in &mut state.fleet.as_mut().unwrap().groups {
        group.sessions.retain(|session| session.name != SMALL);
    }
    state.sessions.retain(|session| session.label != SMALL);
    let shown = transition.publication(&state, true, 10);
    assert!(drawn(&shown).iter().all(|row| !row.starts_with(SMALL)));
}

/// Another session is not the open one before it is up, and a refresh
/// forgets which one was.
#[test]
fn only_the_session_that_was_open_stays_marked_open() {
    let marked = |state: &State| -> Vec<String> {
        (state.fleet.iter().flat_map(|fleet| &fleet.groups))
            .flat_map(|group| &group.sessions)
            .filter(|session| session.active)
            .map(|session| session.name.clone())
            .collect()
    };
    let (mut local, events, state) = at_rest();
    assert_eq!(marked(&state), [SMALL]);
    choose(&mut local, "pane.p13");
    assert_eq!(marked(&catalogs(&events).pop().unwrap()), [SMALL]);

    let (mut local, events, _) = at_rest();
    local.close().unwrap();
    local.state.selected_session = Some(live(HUGE));
    drain(&events);
    local.publish().unwrap();
    assert!(marked(&catalogs(&events).pop().unwrap()).is_empty());

    // Home, then the same session again: not open before it is up.
    let (mut local, events, _) = at_rest();
    let fleet = local.state.fleet.clone();
    local.home(9).unwrap();
    assert!(marked(&catalogs(&events).pop().unwrap()).is_empty());
    local.state.fleet = fleet;
    local.state.selected_session = Some(live(SMALL));
    local.publish().unwrap();
    assert!(marked(&catalogs(&events).pop().unwrap()).is_empty());
}

/// The stream dropped, its tunnel too, and the window is behind others, where
/// a stream that is back takes no input. Through every try, a daemon that
/// came back with new ids included, the open session stays listed once.
#[test]
fn a_reconnect_lists_the_open_session_once_with_its_panes() {
    use crate::tmux_snapshot::browser::native_transport::hold::Hold;
    for restarted in [false, true] {
        for foreground in [true, false] {
            let (mut local, events, mut state) = at_rest();
            let labels = |state: &State| -> Vec<String> {
                (sidebar::rows(state).into_iter())
                    .filter(|row| row.agent.is_none() && row.label != "Agent activity")
                    .map(|row| row.label)
                    .collect()
            };
            let before = labels(&state);
            let mut hold = Hold::new(true);
            hold.observe(&state);
            hold.begin(&state, false);
            state.frame = None;
            state.input_ready = false;
            let what = format!("restarted {restarted}, in front {foreground}");
            let shown = hold.publication(&state);
            assert_eq!(drawn(&shown), drawn(&state), "{what}: the drop");
            local.foreground = foreground;
            let check = |hold: &mut Hold, states: Vec<State>, when: &str| {
                assert!(!states.is_empty(), "{what}: {when}");
                for next in states {
                    let shown = hold.publication(&next);
                    assert!(shown.retained_preview, "{what}: {when}");
                    let rows = labels(&shown);
                    // An agent's name goes with its roster; the pane stays.
                    let same = rows.iter().zip(&before).all(|(now, then)| {
                        now == then || (now.as_str(), then.as_str()) == ("Shell 1", "Reviewer")
                    });
                    assert!(
                        same && rows.len() == before.len(),
                        "{what}: {when}: {rows:?}"
                    );
                }
            };
            let mut scope = local.active.as_ref().unwrap().target.scope.clone();
            local.reconnect_start().unwrap();
            check(&mut hold, catalogs(&events), "the drop");
            // The daemon does not answer; the sessions are read again.
            for _ in 0..2 {
                local.reconnect_retry(reconnect::Failure::Other).unwrap();
                local.reconnect_now(local.state.request).unwrap();
                local.reconnect_tick().unwrap();
                check(&mut hold, catalogs(&events), "a try");
            }
            let mut catalog = catalog(3);
            if restarted {
                scope.generation = uuid::Uuid::new_v4().to_string();
            }
            catalog.servers = vec![ServerRegistration::Online {
                label: "Test".into(),
                scope: scope.clone(),
            }];
            catalog.sessions[0].scope = scope;
            local.stage = None;
            local.submitted = false;
            local.receive_catalog(catalog, true).unwrap();
            check(&mut hold, catalogs(&events), "the sessions are back");
            answer(&mut local, 20);
            issue(&mut local);
            check(&mut hold, catalogs(&events), "the stream is asked for");
            notice(&mut local, whole(), None);
            local.publish().unwrap();
            let mut back = catalogs(&events).pop().unwrap();
            paint(&mut back);
            back.input_ready = foreground;
            let shown = hold.publication(&back);
            assert!(!shown.retained_preview);
            let rows = labels(&shown);
            assert_eq!(rows.len(), before.len(), "{what}: back: {rows:?}");
            assert_eq!(rows.iter().filter(|row| *row == SMALL).count(), 1);
            assert_eq!(rows[0], SMALL, "{what}: it still leads");
        }
    }
}

/// A machine that is away says so while its session's stream reconnects, and
/// none of its sessions leads anywhere, the open one included.
#[test]
fn a_machine_that_is_away_keeps_its_words_and_gets_no_target() {
    use crate::tmux_snapshot::browser::native_transport::hold::Hold;
    let (_local, _events, mut state) = at_rest();
    let mut hold = Hold::new(true);
    hold.observe(&state);
    hold.begin(&state, false);
    state.frame = None;
    state.input_ready = false;
    let group = &mut state.fleet.as_mut().unwrap().groups[0];
    group.state = fleet::Phase::Disconnected;
    let since = Instant::now() - Duration::from_secs(20);
    group.away = Some((since, std::time::SystemTime::now()));
    state.agents_last_known = true;
    let shown = hold.publication(&state);
    assert!(shown.agents_last_known, "its agents are last known");
    let rows = sidebar::rows(&shown);
    let small: Vec<_> = rows.iter().filter(|row| row.label == SMALL).collect();
    assert_eq!(small.len(), 1);
    assert_eq!(small[0].aside.as_deref(), Some("away"));
    assert!(rows.iter().all(|row| !matches!(
        row.target,
        Some(
            sidebar::Target::FleetSession { .. }
                | sidebar::Target::Session(_)
                | sidebar::Target::FleetAgent { .. }
        )
    )));
}
