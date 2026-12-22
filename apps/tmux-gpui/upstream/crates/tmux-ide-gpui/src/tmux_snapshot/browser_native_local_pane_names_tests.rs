//! #1013: a pane keeps its name while its stream is replaced, and a pane
//! nothing has named yet reads "Pane". A pane's id is never its name.
use super::*;
use herdr_client::tmux_daemon::InventoryWindow;
use herdr_client::tmux_topology::Layout;
#[path = "browser_native_local_switch_sidebar_tests.rs"]
mod switch_sidebar;

const NEUTRAL: &str = "Pane";

/// The session's windows: `window.a` holds panes 0 to 9, and so on.
fn windows() -> Vec<InventoryWindow> {
    [
        ("window.a", 0..10),
        ("window.b", 10..20),
        ("window.c", 20..30),
    ]
    .into_iter()
    .map(|(id, range)| InventoryWindow {
        id: id.into(),
        active: id == "window.b",
        panes: range.map(|i| format!("pane.p{i}")).collect(),
    })
    .collect()
}
fn layout(window: &str, panes: &[(&str, Option<&str>)]) -> Layout {
    let rows: Vec<serde_json::Value> = (panes.iter().enumerate())
        .map(|(index, (pane, name))| serde_json::json!({"pane":pane,"displayName":name,"displayNameSource":name.map(|_| "process"),"left":index * 10,"top":0,"width":9,"height":24,"active":index == 0}))
        .collect();
    serde_json::from_value(
        serde_json::json!({"type":"layout","semanticWindowId":window,"windowName":"Editor",
        "currentWindow":true,"cols":120,"rows":24,"zoomed":false,"panes":rows}),
    )
    .unwrap()
}
/// Every window of the session, each pane named after its number.
fn all_layouts() -> Vec<Layout> {
    windows()
        .iter()
        .map(|window| {
            let names: Vec<_> = window.panes.iter().map(|id| (id, name(id))).collect();
            let rows: Vec<_> = (names.iter())
                .map(|(id, name)| (id.as_str(), Some(name.as_str())))
                .collect();
            layout(&window.id, &rows)
        })
        .collect()
}
fn name(id: &str) -> String {
    id.replace("pane.p", "Shell ")
}
fn issue(local: &mut Local) {
    let Some(stage @ Stage::Issue { .. }) = local.stage.take() else {
        panic!("expected an issue");
    };
    let Stage::Issue {
        panes, selected, ..
    } = &stage
    else {
        unreachable!()
    };
    let handoff = herdr_client::tmux_handoff::Handoff::parse(
        serde_json::json!({
            "descriptor": {"protocolVersion":2,"webSocketUrl":"ws://127.0.0.1:4111/v2/terminal/pane-streams/redeem","subprotocol":herdr_client::tmux_stream::SUBPROTOCOL,"redemptionTicket":format!("ps2_{}","a".repeat(43)),"daemonInstanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc","requestId":"d9c81ebd-5785-45a3-9206-a2aa497d68fd","expiresAt":9999999999999u64,"panes":panes,"effectiveViewerMode":"interactive"},
            "origin": "tmux-ide://app",
            "hostClientId": "gpui:d9c81ebd-5785-45a3-9206-a2aa497d68fe",
            "workspaceName": "fixture",
            "selectedPane": selected,
        })
        .to_string()
        .as_bytes(),
    )
    .unwrap();
    local
        .completed(stage, CatalogResult::Issued(Box::new(handoff)))
        .unwrap();
}
/// The daemon answers an open: 30 panes in three windows, or `count` panes
/// that fit one stream.
fn answer(local: &mut Local, count: usize) {
    let Some(stage @ Stage::Open { .. }) = local.stage.take() else {
        panic!("expected an open");
    };
    local
        .completed(
            stage,
            CatalogResult::Opened {
                workspace_name: "fixture".into(),
                panes: panes(count),
                windows: (count == 30).then(windows),
            },
        )
        .unwrap();
}
fn choose(local: &mut Local, pane: &str) {
    let request = local.state.request + 1;
    let id = pane.into();
    local.command(Command::Pane { request, id }).unwrap();
}
/// The open stream's layout notice; `issued` when the stream names its set.
fn notice(local: &mut Local, layouts: Vec<Layout>, issued: Option<&[&str]>) {
    let route = local.active.as_ref().unwrap();
    let command = Command::NativeTerminalCatalog {
        version: 1,
        id: route.id.clone(),
        request: route.request,
        pane: local.state.selected_pane.clone().unwrap(),
        live_session_id: route.target.live.clone(),
        generation: route.target.scope.generation.clone(),
        presence_revision: local.presence_revision,
        layouts,
        issued: issued.map(|panes| panes.iter().map(|id| (*id).to_owned()).collect()),
    };
    local.command(command).unwrap();
}
/// The panes of every state published since the last call, as id and name.
fn published(events: &mpsc::Receiver<Incoming>) -> Vec<Vec<(String, String)>> {
    (events.try_iter())
        .filter_map(|event| match event {
            Incoming::Catalog(state) => Some(
                (state.panes.iter())
                    .map(|pane| (pane.id.clone(), pane.label.clone()))
                    .collect(),
            ),
            _ => None,
        })
        .collect()
}
fn named(ids: &[String]) -> Vec<(String, String)> {
    ids.iter().map(|id| (id.clone(), name(id))).collect()
}
/// A session open on `window.b`, with every window's panes named.
fn opened() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = loaded(3);
    local.open(4, key(&local, SMALL), None).unwrap();
    answer(&mut local, 30);
    issue(&mut local);
    drain(&events);
    notice(&mut local, all_layouts(), None);
    assert_eq!(published(&events), [named(&panes(30))]);
    (local, events)
}

#[test]
fn a_known_name_stays_through_a_window_switch_in_front_and_behind() {
    for foreground in [true, false] {
        let (mut local, events) = opened();
        choose(&mut local, "pane.p3");
        answer(&mut local, 30);
        // The window may leave the front once its stream is asked for.
        local.foreground = foreground;
        issue(&mut local);
        let window = windows()[0].panes.clone();
        assert_eq!(
            published(&events).last(),
            Some(&named(&window)),
            "foreground {foreground}: the new stream's panes lost their names"
        );
        let pane = (local.state.panes.iter()).find(|pane| pane.id == "pane.p3");
        assert_eq!(pane.unwrap().window_id.as_deref(), Some("window.a"));
        // Behind other windows the layout's names wait for the front.
        notice(&mut local, all_layouts(), None);
        let kept = if foreground { panes(30) } else { window };
        let last: Vec<_> = (local.state.panes.iter())
            .map(|pane| (pane.id.clone(), pane.label.clone()))
            .collect();
        assert_eq!(last, named(&kept), "foreground {foreground}");
    }
}

/// The switch away narrows the list to the new window's panes. Switching
/// back before a layout arrives still finds the first window's names.
#[test]
fn a_known_name_stays_through_a_switch_away_and_back() {
    let (mut local, events) = opened();
    for (pane, window) in [("pane.p3", 0), ("pane.p25", 2), ("pane.p12", 1)] {
        choose(&mut local, pane);
        answer(&mut local, 30);
        issue(&mut local);
        assert_eq!(
            published(&events).last(),
            Some(&named(&windows()[window].panes)),
            "the switch to {pane}"
        );
    }
}

#[test]
fn a_known_name_stays_when_a_lost_stream_is_replaced() {
    let (mut local, events) = opened();
    local.foreground = false;
    local.reconnect_start().unwrap();
    local.reconnect_now(local.state.request).unwrap();
    local.reconnect_tick().unwrap();
    issue(&mut local);
    let states = published(&events);
    assert_eq!(states.last(), Some(&named(&windows()[1].panes)));
    // The other windows' names are still known to the next switch.
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    assert_eq!(published(&events).last(), Some(&named(&windows()[0].panes)));
}

/// The name a pane has now is the one kept, not the one it had when the
/// session was first opened.
#[test]
fn a_renamed_pane_keeps_its_new_name() {
    let (mut local, events) = opened();
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    let mut layouts = all_layouts();
    layouts[0].panes[3].display_name = Some("Build".into());
    notice(&mut local, layouts, None);
    choose(&mut local, "pane.p25");
    answer(&mut local, 30);
    issue(&mut local);
    drain(&events);
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    let last = published(&events).pop().unwrap();
    assert_eq!(last[3], ("pane.p3".into(), "Build".into()));
}

#[test]
fn a_first_open_names_no_pane_by_its_id() {
    for foreground in [true, false] {
        let (mut local, events) = loaded(3);
        local.open(4, key(&local, SMALL), None).unwrap();
        answer(&mut local, 3);
        local.foreground = foreground;
        issue(&mut local);
        let neutral: Vec<_> = (panes(3).into_iter())
            .map(|id| (id, NEUTRAL.to_owned()))
            .collect();
        assert_eq!(published(&events).last(), Some(&neutral));
    }
}

/// Opens the session named `label` as the window does, and has its stream
/// issued for `count` panes.
fn go(local: &mut Local, label: &str, count: usize) {
    let request = local.state.request + 1;
    let id = key(local, label);
    local.command(Command::Session { request, id }).unwrap();
    answer(local, count);
    issue(local);
}
/// Two sessions with the same pane ids, as two projects that start the same
/// command have: "small" is open with named panes, "other" is listed.
fn sharing() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = fixture();
    let mut catalog = catalog(3);
    (catalog.sessions[0].sessions).push(session("other", 2, Some(1)));
    local.receive_catalog(catalog, false).unwrap();
    go(&mut local, SMALL, 3);
    let rows: Vec<_> = [
        ("pane.p0", "API logs"),
        ("pane.p1", "Deploy"),
        ("pane.p2", "Tail"),
    ]
    .map(|(id, name)| (id, Some(name)))
    .into();
    notice(&mut local, vec![layout("window.a", &rows)], None);
    drain(&events);
    assert_eq!(local.state.panes[0].label, "API logs");
    (local, events)
}
fn assert_unnamed(local: &Local, when: &str) {
    for pane in &local.state.panes {
        assert_eq!(
            (pane.label.as_str(), pane.window_label.as_deref()),
            (NEUTRAL, None),
            "{when}: {} is named after another session's pane",
            pane.id
        );
        assert_eq!(pane.window_id, None, "{when}: {}", pane.id);
    }
}

/// A pane id is not unique across sessions: panes started with the same
/// command have the same one.
#[test]
fn a_direct_switch_to_another_session_takes_none_of_its_names() {
    // From a list a layout gave, and from one kept by a window switch.
    for (foreground, switched) in [(true, false), (false, false), (true, true), (false, true)] {
        let (mut local, events) = sharing();
        if switched {
            choose(&mut local, "pane.p1");
            answer(&mut local, 3);
            issue(&mut local);
            drain(&events);
        }
        go(&mut local, "other", 2);
        local.foreground = foreground;
        assert_eq!(local.state.panes.len(), 2);
        assert_unnamed(&local, "the switch");
        let shown = published(&events).pop().unwrap();
        assert!(shown.iter().all(|(_, label)| label == NEUTRAL), "{shown:?}");
        // Nor when the new session's stream is replaced or gains the pane.
        local.reconnect_start().unwrap();
        local.reconnect_now(local.state.request).unwrap();
        local.reconnect_tick().unwrap();
        issue(&mut local);
        assert_unnamed(&local, "a reconnect");
        let set = ["pane.p0", "pane.p1", "pane.p2"];
        notice(&mut local, vec![], Some(&set));
        assert_eq!(local.state.panes.len(), 3);
        assert_unnamed(&local, "a pane that joins");
    }
}

/// The same by way of Home, which keeps the first session's stream and list
/// for Back.
#[test]
fn a_switch_by_way_of_home_takes_no_names_and_back_has_its_own() {
    let (mut local, events) = sharing();
    let home = |local: &mut Local| {
        let route = local.active.as_ref().unwrap();
        let scope = route.target.scope.clone();
        local.park.parkable = Some(route.id.clone());
        let request = local.state.request + 1;
        local.command(Command::Home { request }).unwrap();
        let mut catalog = catalog(3);
        catalog.servers = vec![ServerRegistration::Online {
            label: "Test".into(),
            scope: scope.clone(),
        }];
        catalog.sessions[0].scope = scope;
        (catalog.sessions[0].sessions).push(session("other", 2, Some(1)));
        local.stage = None;
        local.receive_catalog(catalog, false).unwrap();
        drain(&events);
    };
    home(&mut local);
    let request = local.state.request + 1;
    let id = key(&local, SMALL);
    local.command(Command::Session { request, id }).unwrap();
    assert_eq!(
        local.state.panes[0].label, "API logs",
        "Back lost its names"
    );
    drain(&events);
    home(&mut local);
    go(&mut local, "other", 2);
    assert_unnamed(&local, "the switch");
}

/// A pane only the session left behind has is no choice in the new one.
#[test]
fn a_pane_of_the_session_left_behind_cannot_be_chosen() {
    let (mut local, _events) = sharing();
    let request = local.state.request + 1;
    let id = key(&local, "other");
    local.command(Command::Session { request, id }).unwrap();
    choose(&mut local, "pane.p2");
    let Some(Stage::Open { preferred, .. }) = &local.stage else {
        panic!("the open went away");
    };
    assert_eq!((preferred, local.state.request), (&None, request));
    answer(&mut local, 2);
    issue(&mut local);
    choose(&mut local, "pane.p2");
    assert!(local.stage.is_none(), "the session was opened again");
    assert_eq!(local.state.request, request);
}

/// The names kept for later streams are those of the panes a layout still
/// lists: panes that come and go in a long session do not pile up.
#[test]
fn the_kept_names_do_not_grow_with_every_pane_that_was() {
    let (mut local, events) = sharing();
    for round in 0..8 {
        choose(&mut local, "pane.p0");
        answer(&mut local, 3);
        issue(&mut local);
        let new = format!("pane.new{round}");
        let set = ["pane.p0", new.as_str()];
        let rows = set.map(|id| (id, Some("Shell")));
        notice(&mut local, vec![layout("window.a", &rows)], Some(&set));
        drain(&events);
        assert_eq!(local.state.panes.len(), 2);
        assert!(local.listed_panes.len() <= 3, "round {round}");
    }
}

/// `all_layouts` as they are once pane `id` closed.
fn layouts_without(id: &str) -> Vec<Layout> {
    let mut layouts = all_layouts();
    for window in &mut layouts {
        window.panes.retain(|row| row.pane.as_deref() != Some(id));
    }
    layouts
}
/// Chooses `pane` and has the stream of its window issued.
fn switch(local: &mut Local, events: &mpsc::Receiver<Incoming>, pane: &str) {
    choose(local, pane);
    answer(local, 30);
    issue(local);
    drain(events);
}
fn shown<'a>(local: &'a Local, id: &str) -> Option<&'a str> {
    let pane = local.state.panes.iter().find(|pane| pane.id == id)?;
    Some(&pane.label)
}

/// A closed pane's id can come back in the same session, on a pane that was
/// started again. That pane is not the one that had the name.
#[test]
fn a_closed_panes_id_comes_back_without_its_name() {
    // A session streamed whole.
    let (mut local, _events) = sharing();
    choose(&mut local, "pane.p0");
    answer(&mut local, 3);
    issue(&mut local);
    local.foreground = false;
    let all = ["pane.p0", "pane.p1", "pane.p2"];
    notice(&mut local, vec![], Some(&all[..2]));
    notice(&mut local, vec![], Some(&all));
    assert_eq!(shown(&local, "pane.p2"), Some(NEUTRAL));
    assert_eq!(shown(&local, "pane.p1"), Some("Deploy"));

    // A window's stream: a pane of that window, then one of another window.
    for (id, visit) in [("pane.p5", None), ("pane.p25", Some("pane.p20"))] {
        let (mut local, events) = opened();
        switch(&mut local, &events, "pane.p3");
        local.foreground = false;
        let set = windows()[0].panes.clone();
        let set: Vec<&str> = set.iter().map(String::as_str).collect();
        let left: Vec<&str> = set.iter().copied().filter(|pane| *pane != id).collect();
        notice(&mut local, layouts_without(id), Some(&left));
        assert_eq!(shown(&local, id), None, "{id} is still listed");
        notice(&mut local, all_layouts(), Some(&set));
        if let Some(pane) = visit {
            switch(&mut local, &events, pane);
        }
        assert_eq!(shown(&local, id), Some(NEUTRAL), "{id}");
        let named = local.state.panes.iter().filter(|p| p.label != NEUTRAL);
        assert_eq!(named.count(), 9, "{id}: another pane lost its name");
    }
}

/// Not closed: a pane that moved to another window, one a zoomed window
/// hides, and one that joined after the layout was sent.
#[test]
fn a_pane_that_is_only_out_of_sight_keeps_its_name() {
    for foreground in [true, false] {
        // Moved from the stream's window to another one, and back.
        let (mut local, events) = opened();
        switch(&mut local, &events, "pane.p3");
        local.foreground = foreground;
        let set = windows()[0].panes.clone();
        let left: Vec<&str> = (set.iter().map(String::as_str))
            .filter(|pane| *pane != "pane.p5")
            .collect();
        let mut layouts = all_layouts();
        let moved = layouts[0].panes.remove(5);
        layouts[2].panes.push(moved);
        notice(&mut local, layouts, Some(&left));
        switch(&mut local, &events, "pane.p5");
        assert_eq!(shown(&local, "pane.p5"), Some("Shell 5"), "{foreground}");

        // Hidden: a zoomed window's layout shows one pane.
        let (mut local, events) = opened();
        switch(&mut local, &events, "pane.p3");
        local.foreground = foreground;
        let mut layouts = all_layouts();
        layouts[2].zoomed = true;
        layouts[2].panes.truncate(1);
        let set: Vec<&str> = set.iter().map(String::as_str).collect();
        notice(&mut local, layouts, Some(&set));
        switch(&mut local, &events, "pane.p20");
        assert_eq!(shown(&local, "pane.p25"), Some("Shell 25"), "{foreground}");
    }
    // A layout row without an id: some pane is there, and not which one.
    let (mut local, events) = opened();
    switch(&mut local, &events, "pane.p3");
    let mut layouts = all_layouts();
    layouts[2].panes[5].pane = None;
    let set = windows()[0].panes.clone();
    let set: Vec<&str> = set.iter().map(String::as_str).collect();
    notice(&mut local, layouts, Some(&set));
    switch(&mut local, &events, "pane.p20");
    assert_eq!(shown(&local, "pane.p25"), Some("Shell 25"));
    // The set names a new pane before the layout does.
    let (mut local, events) = opened();
    switch(&mut local, &events, "pane.p3");
    local.foreground = false;
    let mut set = windows()[0].panes.clone();
    set.push("pane.new".into());
    let set: Vec<&str> = set.iter().map(String::as_str).collect();
    notice(&mut local, all_layouts(), Some(&set));
    assert_eq!(shown(&local, "pane.new"), Some(NEUTRAL));
}

/// The same when the first thing to replace the whole list is a layout with
/// a zoomed window. A name that layout changes is the one kept.
#[test]
fn a_zoomed_window_costs_no_names_and_a_rename_beside_it_is_kept() {
    let (mut local, events) = opened();
    let mut layouts = all_layouts();
    layouts[2].zoomed = true;
    layouts[2].panes.truncate(1);
    layouts[1].panes[2].display_name = Some("Build".into());
    let set = windows()[1].panes.clone();
    let set: Vec<&str> = set.iter().map(String::as_str).collect();
    notice(&mut local, layouts, Some(&set));
    assert_eq!(shown(&local, "pane.p12"), Some("Build"));
    switch(&mut local, &events, "pane.p20");
    assert_eq!(shown(&local, "pane.p25"), Some("Shell 25"));
    switch(&mut local, &events, "pane.p12");
    assert_eq!(shown(&local, "pane.p12"), Some("Build"));
}

/// A notice without a layout says nothing about other windows' panes.
#[test]
fn a_notice_without_a_layout_forgets_no_pane() {
    let (mut local, events) = opened();
    switch(&mut local, &events, "pane.p3");
    let set = windows()[0].panes.clone();
    let set: Vec<&str> = set.iter().map(String::as_str).collect();
    notice(&mut local, vec![], Some(&set));
    switch(&mut local, &events, "pane.p20");
    assert_eq!(shown(&local, "pane.p25"), Some("Shell 25"));
}

/// A daemon whose streams do not follow a close opens a new one, and its
/// layout no longer has the closed pane.
#[test]
fn a_closed_pane_is_forgotten_without_in_place_changes_too() {
    let (mut local, _events) = sharing();
    let reopen = |local: &mut Local, count: usize| {
        choose(local, "pane.p0");
        answer(local, count);
        issue(local);
    };
    reopen(&mut local, 2);
    let rows = [("pane.p0", Some("API logs")), ("pane.p1", Some("Deploy"))];
    notice(&mut local, vec![layout("window.a", &rows)], None);
    reopen(&mut local, 3);
    assert_eq!(shown(&local, "pane.p2"), Some(NEUTRAL));
    assert_eq!(shown(&local, "pane.p1"), Some("Deploy"));
}

/// The open names each pane's window. A pane moved since the last layout
/// keeps its name and not its old window.
#[test]
fn a_moved_pane_is_not_listed_under_its_old_window() {
    let (mut local, events) = loaded(3);
    local.open(4, key(&local, SMALL), None).unwrap();
    answer(&mut local, 3);
    issue(&mut local);
    let ids = panes(3);
    let names: Vec<String> = ids.iter().map(|id| name(id)).collect();
    let row = |i: usize| (ids[i].as_str(), Some(names[i].as_str()));
    let layouts = vec![
        layout("window.a", &[row(0), row(1)]),
        layout("window.b", &[row(2)]),
    ];
    notice(&mut local, layouts, None);
    choose(&mut local, "pane.p0");
    let Some(stage) = local.stage.take() else {
        panic!("expected an open");
    };
    let window = |id: &str, panes: &[usize]| InventoryWindow {
        id: id.into(),
        active: id == "window.a",
        panes: panes.iter().map(|i| ids[*i].clone()).collect(),
    };
    local
        .completed(
            stage,
            CatalogResult::Opened {
                workspace_name: "fixture".into(),
                panes: ids.clone(),
                windows: Some(vec![window("window.a", &[0]), window("window.b", &[1, 2])]),
            },
        )
        .unwrap();
    local.foreground = false;
    issue(&mut local);
    assert_eq!(published(&events).last(), Some(&named(&ids)));
    let windows: Vec<_> = (local.state.panes.iter())
        .map(|pane| (pane.window_id.as_deref(), pane.window_label.as_deref()))
        .collect();
    assert_eq!(
        windows,
        [
            (Some("window.a"), Some("Editor")),
            (None, None),
            (Some("window.b"), Some("Editor")),
        ]
    );
}

/// #1007 publishes a pane that joined the stream before a layout names it.
#[test]
fn a_pane_that_joins_the_stream_reads_pane_until_the_layout_names_it() {
    // Whole-session streams, then window streams.
    for count in [2, 30] {
        for foreground in [true, false] {
            let (mut local, events) = loaded(3);
            local.open(4, key(&local, SMALL), None).unwrap();
            answer(&mut local, count);
            issue(&mut local);
            local.foreground = foreground;
            drain(&events);
            let mut set = if count == 2 {
                panes(2)
            } else {
                windows()[1].panes.clone()
            };
            set.push("pane.new".into());
            let set: Vec<&str> = set.iter().map(String::as_str).collect();
            // The layout does not show the new pane yet.
            notice(&mut local, vec![], Some(&set));
            let last = published(&events).pop().unwrap();
            assert_eq!(last.last(), Some(&("pane.new".into(), NEUTRAL.into())));
            local.foreground = true;
            let rows: Vec<_> = set.iter().map(|id| (*id, Some("Split"))).collect();
            notice(&mut local, vec![layout("window.b", &rows)], Some(&set));
            let last = published(&events).pop().unwrap();
            assert_eq!(last.last(), Some(&("pane.new".into(), "Split".into())));
        }
    }
}

/// A pane of another window that joins this window's stream brings its name.
#[test]
fn a_known_pane_that_joins_the_stream_brings_its_name() {
    let (mut local, events) = opened();
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    local.foreground = false;
    drain(&events);
    let mut set = windows()[0].panes.clone();
    set.push("pane.p25".into());
    let ids: Vec<&str> = set.iter().map(String::as_str).collect();
    notice(&mut local, vec![], Some(&ids));
    assert_eq!(published(&events).last(), Some(&named(&set)));
}

/// The same in a session streamed whole.
#[test]
fn a_known_pane_that_rejoins_a_whole_session_stream_brings_its_name() {
    let (mut local, events) = loaded(3);
    local.open(4, key(&local, SMALL), None).unwrap();
    answer(&mut local, 3);
    issue(&mut local);
    let names = panes(3);
    let rows: Vec<(&str, String)> = names.iter().map(|id| (id.as_str(), name(id))).collect();
    let rows: Vec<_> = (rows.iter())
        .map(|(id, name)| (*id, Some(name.as_str())))
        .collect();
    notice(&mut local, vec![layout("window.a", &rows)], None);
    choose(&mut local, "pane.p0");
    answer(&mut local, 2);
    issue(&mut local);
    drain(&events);
    let set: Vec<&str> = names.iter().map(String::as_str).collect();
    notice(&mut local, vec![], Some(&set));
    assert_eq!(published(&events).last(), Some(&named(&names)));
}

/// After a switch the list holds one window. A layout that names no pane of
/// another window still lists it by the name it had there.
#[test]
fn a_layout_without_names_keeps_the_other_windows_names() {
    let (mut local, events) = opened();
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    drain(&events);
    let mut layouts = all_layouts();
    for pane in &mut layouts[2].panes {
        pane.display_name = None;
        pane.display_name_source = None;
    }
    notice(&mut local, layouts, None);
    assert_eq!(published(&events).last(), Some(&named(&panes(30))));
}

/// The daemon sends no name for a pane it has not read yet, and an old one
/// sends windows without an identity.
#[test]
fn a_layout_without_a_name_keeps_the_known_one_and_never_shows_an_id() {
    let (mut local, events) = loaded(3);
    local.open(4, key(&local, SMALL), None).unwrap();
    answer(&mut local, 2);
    issue(&mut local);
    drain(&events);
    let ids = ["pane.p0", "pane.p1"];
    let unnamed = layout("window.a", &[(ids[0], None), (ids[1], Some("Build"))]);
    notice(&mut local, vec![unnamed.clone()], None);
    let labels = |local: &Local| -> Vec<String> {
        (local.state.panes.iter())
            .map(|p| p.label.clone())
            .collect()
    };
    assert_eq!(labels(&local), [NEUTRAL, "Build"]);
    let first = layout("window.a", &[(ids[0], Some("Logs")), (ids[1], None)]);
    notice(&mut local, vec![first], None);
    assert_eq!(labels(&local), ["Logs", "Build"]);
    let source = local.state.panes[1].display_name_source;
    assert_eq!(source, Some(NameSource::Process));
    // No window identity: the names are still the layout's, or the known ones.
    let mut bare = layout("window.a", &[(ids[0], Some("Tests")), (ids[1], None)]);
    bare.semantic_window_id = None;
    notice(&mut local, vec![bare], None);
    assert_eq!(labels(&local), ["Tests", "Build"]);
    assert!(
        local
            .state
            .panes
            .iter()
            .all(|pane| pane.window_id.is_none())
    );
}
