//! #1013: a pane keeps its name while its stream is replaced, and a pane
//! nothing has named yet reads "Pane". A pane's id is never its name.
use super::*;
use herdr_client::tmux_daemon::InventoryWindow;
use herdr_client::tmux_topology::Layout;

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

/// Names are kept per session, as the list of panes a choice may name is.
#[test]
fn another_sessions_open_forgets_the_names() {
    let (mut local, events) = opened();
    choose(&mut local, "pane.p3");
    answer(&mut local, 30);
    issue(&mut local);
    drain(&events);
    local.state.selected_session = Some("another".into());
    local.state.panes.clear();
    local.open(9, key(&local, SMALL), None).unwrap();
    answer(&mut local, 30);
    issue(&mut local);
    let last = published(&events).pop().unwrap();
    assert!(last.iter().all(|(_, label)| label == NEUTRAL), "{last:?}");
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
