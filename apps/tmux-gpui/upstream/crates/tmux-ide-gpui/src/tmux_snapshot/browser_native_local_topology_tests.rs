use super::*;
use herdr_client::tmux_topology::Layout;

fn attached() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = fixture();
    let ServerRegistration::Online { scope, .. } = registration() else {
        unreachable!()
    };
    local.state.surface = Surface::Workspace;
    local.state.request = 5;
    local.presence_revision = 3;
    local.state.selected_session = Some("live".into());
    local.state.selected_pane = Some("left".into());
    local.state.panes = ["left", "right"]
        .into_iter()
        .map(|id| Choice {
            id: id.into(),
            label: id.into(),
            pane_count: None,
            window_id: None,
            browser_icon: None,
            display_name_source: None,
            window_label: None,
            largest_window: None,
        })
        .collect();
    local.active = Some(Route {
        id: "attachment".into(),
        request: 5,
        target: Target {
            scope,
            live: "live".into(),
        },
        workspace: "fixture".into(),
        window: None,
        notice: None,
        window_panes: Vec::new(),
    });
    (local, events)
}
fn layout() -> Layout {
    serde_json::from_value(serde_json::json!({"type":"layout","semanticWindowId":"window", "windowName":"Editor",
        "currentWindow":true,"cols":80,"rows":24,"zoomed":false,
        "panes":[{"pane":"right","displayName":"Build","left":40,"top":0,"width":40,"height":24,"active":false},
        {"pane":"left","displayName":"Shell","left":0,"top":0,"width":40,"height":24,"active":true}]})).unwrap()
}
fn notice(local: &Local, layouts: Vec<Layout>) -> Command {
    Command::NativeTerminalCatalog {
        version: 1,
        id: "attachment".into(),
        request: 5,
        pane: "left".into(),
        live_session_id: "live".into(),
        generation: local
            .active
            .as_ref()
            .unwrap()
            .target
            .scope
            .generation
            .clone(),
        presence_revision: 3,
        layouts,
        issued: None,
    }
}
/// The notice of a stream that follows pane changes in place: `panes` is its
/// whole set, `selected` its selected pane.
fn in_place(local: &Local, layouts: Vec<Layout>, panes: &[&str], selected: &str) -> Command {
    let Command::NativeTerminalCatalog {
        version,
        id,
        request,
        live_session_id,
        generation,
        presence_revision,
        layouts,
        ..
    } = notice(local, layouts)
    else {
        unreachable!()
    };
    Command::NativeTerminalCatalog {
        version,
        id,
        request,
        pane: selected.into(),
        live_session_id,
        generation,
        presence_revision,
        layouts,
        issued: Some(panes.iter().map(|pane| (*pane).to_owned()).collect()),
    }
}
fn layout_of(panes: &[(&str, &str)]) -> Layout {
    let rows: Vec<serde_json::Value> = (panes.iter().enumerate())
        .map(|(index, (pane, name))| serde_json::json!({"pane":pane,"displayName":name,"left":index * 10,"top":0,"width":9,"height":24,"active":index == 0}))
        .collect();
    serde_json::from_value(
        serde_json::json!({"type":"layout","semanticWindowId":"window","windowName":"Editor",
        "currentWindow":true,"cols":80,"rows":24,"zoomed":false,"panes":rows}),
    )
    .unwrap()
}
fn ids(local: &Local) -> Vec<&str> {
    local.state.panes.iter().map(|p| p.id.as_str()).collect()
}

/// #723: another client split a pane in and the stream stayed open. The
/// catalog's pane list (the pane choices, and the panes of the next lease)
/// follows the stream. Without this the notice was dropped as "not the
/// issued set" and the list went stale.
#[test]
fn a_stream_that_followed_a_split_brings_its_new_pane_to_the_catalog() {
    let (mut local, events) = attached();
    let layout = layout_of(&[("left", "Shell"), ("right", "Build"), ("third", "Logs")]);
    let command = in_place(&local, vec![layout], &["left", "right", "third"], "left");
    local.command(command).unwrap();
    assert_eq!(ids(&local), ["left", "right", "third"]);
    assert_eq!(local.state.panes[2].label, "Logs");
    assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    assert!(events.try_recv().is_ok());
}

#[test]
fn a_stream_that_followed_a_close_drops_the_pane_and_moves_a_lost_selection() {
    // The pane that is not selected closed.
    let (mut local, _events) = attached();
    let command = in_place(
        &local,
        vec![layout_of(&[("left", "Shell")])],
        &["left"],
        "left",
    );
    local.command(command).unwrap();
    assert_eq!(ids(&local), ["left"]);
    assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    // The selected pane closed: the stream's selected pane takes over.
    let (mut local, _events) = attached();
    let command = in_place(
        &local,
        vec![layout_of(&[("right", "Build")])],
        &["right"],
        "right",
    );
    local.command(command).unwrap();
    assert_eq!(ids(&local), ["right"]);
    assert_eq!(local.state.selected_pane.as_deref(), Some("right"));
}

/// A selection the user made arrives by its own acknowledgement. A notice
/// that merely names another pane of the same set does not move it.
#[test]
fn a_notice_naming_another_selected_pane_of_the_same_set_changes_nothing() {
    let (mut local, events) = attached();
    let command = in_place(&local, vec![layout()], &["left", "right"], "right");
    local.command(command).unwrap();
    assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    assert_eq!(local.state.panes[0].label, "left", "labels were taken");
    assert!(events.try_recv().is_err());
}

#[test]
fn a_pane_set_no_stream_can_have_is_not_taken() {
    let many: Vec<String> = (0..25).map(|n| format!("pane{n}")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    for (panes, selected) in [
        (vec![], "left"),
        (vec!["left", "left"], "left"),
        (vec!["left", "third"], "right"),
        (many, "pane0"),
    ] {
        let (mut local, events) = attached();
        let command = in_place(&local, vec![layout()], &panes, selected);
        local.command(command).unwrap();
        assert_eq!(ids(&local), ["left", "right"], "{panes:?}");
        assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
        assert!(events.try_recv().is_err());
    }
}

/// A stream whose set is the lease's (a daemon without 119) is judged as
/// before: a layout with another pane set is dropped.
#[test]
fn without_the_capability_a_layout_with_another_pane_set_is_still_dropped() {
    let (mut local, events) = attached();
    let layout = layout_of(&[("left", "Shell"), ("right", "Build"), ("third", "Logs")]);
    local.command(notice(&local, vec![layout])).unwrap();
    assert_eq!(ids(&local), ["left", "right"]);
    assert!(events.try_recv().is_err());
}
#[test]
fn native_topology_updates_labels_and_order_without_changing_selection() {
    let (mut local, events) = attached();
    local.command(notice(&local, vec![layout()])).unwrap();
    assert_eq!(local.state.panes[0].id, "right");
    assert_eq!(local.state.panes[0].label, "Build");
    assert_eq!(local.state.panes[0].window_label.as_deref(), Some("Editor"));
    assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    assert!(local.state.session_catalog_complete);
    assert!(events.try_recv().is_ok());
    local.command(notice(&local, vec![layout()])).unwrap();
    assert!(events.try_recv().is_err());
}
#[test]
fn stale_or_background_topology_cannot_publish() {
    for case in 0..9 {
        let (mut local, events) = attached();
        let mut command = notice(&local, vec![layout()]);
        let Command::NativeTerminalCatalog {
            version,
            id,
            request,
            pane,
            live_session_id,
            generation,
            presence_revision,
            ..
        } = &mut command
        else {
            unreachable!()
        };
        match case {
            0 => *version = 2,
            1 => *id = "retired".into(),
            2 => *request = 4,
            3 => *pane = "right".into(),
            4 => *live_session_id = "other".into(),
            5 => *generation = uuid::Uuid::new_v4().to_string(),
            6 => *presence_revision = 2,
            7 => local.foreground = false,
            _ => local.state.surface = Surface::Home,
        }
        local.command(command).unwrap();
        assert_eq!(local.state.panes[0].label, "left");
        assert!(events.try_recv().is_err());
    }
}
#[test]
fn partial_duplicate_or_unknown_inventory_cannot_publish() {
    for case in 0..4 {
        let (mut local, events) = attached();
        let mut window = layout();
        match case {
            0 => {
                window.panes.pop();
            }
            1 => window.panes.push(window.panes[0].clone()),
            2 => window.panes[0].pane = Some("foreign".into()),
            _ => window.panes.clear(),
        }
        local.command(notice(&local, vec![window])).unwrap();
        assert_eq!(local.state.panes[0].label, "left");
        assert!(events.try_recv().is_err());
    }
}
#[test]
fn labels_are_bounded_cleaned_and_have_fallbacks() {
    let (mut local, _events) = attached();
    let mut window = layout();
    window.window_name = Some("\n\t".into());
    window.panes[0].display_name = Some("😀".repeat(200));
    window.panes[1].display_name = Some(" shell\u{7f}label\u{9f} ".into());
    local.command(notice(&local, vec![window])).unwrap();
    assert_eq!(local.state.panes[0].label.len(), 512);
    assert_eq!(local.state.panes[0].window_label.as_deref(), Some("Window"));
    assert_eq!(local.state.panes[1].label, "shell label");
}
#[test]
fn each_panes_name_source_reaches_its_choice() {
    use crate::tmux_snapshot::browser::NameSource;
    use herdr_client::tmux_topology::DisplayNameSource;
    let (mut local, _events) = attached();
    let mut window = layout();
    window.panes[0].display_name_source = Some(DisplayNameSource::Process);
    window.panes[1].display_name_source = Some(DisplayNameSource::Generated);
    local.command(notice(&local, vec![window])).unwrap();
    let sources: Vec<_> = local
        .state
        .panes
        .iter()
        .map(|p| (p.id.as_str(), p.display_name_source))
        .collect();
    assert_eq!(
        sources,
        [
            ("right", Some(NameSource::Process)),
            ("left", Some(NameSource::Generated)),
        ]
    );
}

/// PM, 17 Nov: in a window that is not the key window, a pane closed by
/// another client stayed in the pane list until the window was activated: the
/// catalog notice was dropped in the background. A stream's own pane set is
/// followed in front or behind; the window's labels wait for the front.
#[test]
fn an_inactive_window_follows_its_streams_pane_set() {
    for (panes, layout) in [
        (vec!["left"], layout_of(&[("left", "Shell")])),
        (
            vec!["left", "right", "third"],
            layout_of(&[("left", "Shell"), ("right", "Build"), ("third", "Logs")]),
        ),
    ] {
        let (mut local, events) = attached();
        local.foreground = false;
        let command = in_place(&local, vec![layout], &panes, "left");
        local.command(command).unwrap();
        assert_eq!(ids(&local), panes, "the inactive window kept a stale list");
        assert!(events.try_recv().is_ok(), "the change was not published");
        assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    }
}
/// #895: the panes the layout badges as chats reach the published state
/// with their chat, a changed or dropped badge publishes the change, and a
/// layout that names no chat publishes none.
#[test]
fn chat_panes_reach_the_state_and_follow_their_badge() {
    let (mut local, events) = attached();
    let with_chat = |chat: serde_json::Value| -> Layout {
        let mut value = serde_json::to_value(layout()).unwrap();
        value["panes"][0]["chat"] = chat;
        serde_json::from_value(value).unwrap()
    };
    let badge = |id: &str| serde_json::json!({"chatId": id, "harness": "claude-code"});
    local
        .command(notice(&local, vec![with_chat(badge("chat_first"))]))
        .unwrap();
    assert!(events.try_recv().is_ok());
    let chats: Vec<(&str, &str)> = (local.state.chat_panes.iter())
        .map(|(pane, badge)| (pane.as_str(), badge.chat_id.as_str()))
        .collect();
    assert_eq!(chats, [("right", "chat_first")]);
    local
        .command(notice(&local, vec![with_chat(badge("chat_second"))]))
        .unwrap();
    assert!(events.try_recv().is_ok(), "the new chat was not published");
    assert_eq!(
        local.state.chat_panes["right"].chat_id.as_str(),
        "chat_second"
    );
    local
        .command(notice(&local, vec![with_chat(serde_json::Value::Null)]))
        .unwrap();
    assert!(
        events.try_recv().is_ok(),
        "the closed chat was not published"
    );
    assert!(local.state.chat_panes.is_empty());
    local.command(notice(&local, vec![layout()])).unwrap();
    assert!(events.try_recv().is_err());
}

/// #718: the panes the layout calls plain browsers reach the published state,
/// and a later layout that changes a pane's kind publishes the change.
#[test]
fn plain_browser_panes_reach_the_state_and_follow_their_kind() {
    let (mut local, events) = attached();
    let with_kind = |kind: serde_json::Value| -> Layout {
        let mut value = serde_json::to_value(layout()).unwrap();
        value["panes"][0]["browserKind"] = kind;
        serde_json::from_value(value).unwrap()
    };
    local
        .command(notice(&local, vec![with_kind("plain".into())]))
        .unwrap();
    assert!(events.try_recv().is_ok());
    assert_eq!(
        local.state.plain_browsers.iter().collect::<Vec<_>>(),
        ["right"]
    );
    // The browser published its controls: native now, not plain.
    local
        .command(notice(&local, vec![with_kind("native".into())]))
        .unwrap();
    assert!(events.try_recv().is_ok(), "the change was not published");
    assert!(local.state.plain_browsers.is_empty());
    local
        .command(notice(&local, vec![with_kind("plain".into())]))
        .unwrap();
    assert!(events.try_recv().is_ok());
    // The browser exited: no kind.
    local
        .command(notice(&local, vec![with_kind(serde_json::Value::Null)]))
        .unwrap();
    assert!(events.try_recv().is_ok(), "the change was not published");
    assert!(local.state.plain_browsers.is_empty());
    local.command(notice(&local, vec![layout()])).unwrap();
    assert!(events.try_recv().is_err());
}

/// #806: a window stream (window `window`, panes left and right) of a session
/// that also has window `other`. The layout shows both windows.
fn window_route(local: &mut Local) {
    let route = local.active.as_mut().unwrap();
    route.window = Some("window".into());
    route.window_panes = vec!["left".into(), "right".into()];
}
fn other_window() -> Layout {
    serde_json::from_value(serde_json::json!({"type":"layout","semanticWindowId":"other","windowName":"Logs",
        "currentWindow":false,"cols":80,"rows":24,"zoomed":false,
        "panes":[{"pane":"far","displayName":"Tail","left":0,"top":0,"width":80,"height":24,"active":true}]}))
    .unwrap()
}

#[test]
fn a_window_stream_lists_every_windows_panes_and_keeps_its_own_set() {
    let (mut local, _events) = attached();
    window_route(&mut local);
    local
        .command(notice(&local, vec![layout(), other_window()]))
        .unwrap();
    assert_eq!(ids(&local), ["right", "left", "far"]);
    let far = &local.state.panes[2];
    assert_eq!(
        (far.window_id.as_deref(), far.label.as_str()),
        (Some("other"), "Tail")
    );
    // The stream's own set, which a rebind re-issues, is unchanged.
    assert_eq!(
        local.active.as_ref().unwrap().window_panes,
        ["left", "right"]
    );
    // A whole-session stream still refuses a layout showing a pane it lacks.
    let (mut local, _events) = attached();
    local
        .command(notice(&local, vec![layout(), other_window()]))
        .unwrap();
    assert_eq!(ids(&local), ["left", "right"]);
    assert!(local.state.panes[0].window_id.is_none());
}

#[test]
fn a_window_stream_whose_own_pane_is_missing_from_the_layout_is_not_labelled() {
    let (mut local, _events) = attached();
    window_route(&mut local);
    local.active.as_mut().unwrap().window_panes =
        vec!["left".into(), "right".into(), "gone".into()];
    local
        .command(notice(&local, vec![layout(), other_window()]))
        .unwrap();
    assert!(
        local
            .state
            .panes
            .iter()
            .all(|pane| pane.window_id.is_none())
    );
}

#[test]
fn a_window_stream_follows_its_pane_set_on_the_route() {
    let (mut local, _events) = attached();
    window_route(&mut local);
    let window = layout_of(&[("left", "Shell"), ("right", "Build"), ("third", "Logs")]);
    let command = in_place(
        &local,
        vec![window, other_window()],
        &["left", "right", "third"],
        "left",
    );
    local.command(command).unwrap();
    assert_eq!(
        local.active.as_ref().unwrap().window_panes,
        ["left", "right", "third"]
    );
    assert_eq!(ids(&local), ["left", "right", "third", "far"]);
}

/// The view learns that the session is streamed by window: choosing a pane
/// of another window then holds keys for it (pending_input/window_switch.rs).
#[test]
fn a_window_route_is_published_as_a_window_stream() {
    let (mut local, events) = attached();
    local.publish().unwrap();
    let whole = events.try_iter().filter_map(|e| match e {
        Incoming::Catalog(state) => Some(state.window_stream),
        _ => None,
    });
    assert_eq!(whole.last(), Some(false));
    window_route(&mut local);
    local.publish().unwrap();
    let windowed = events.try_iter().filter_map(|e| match e {
        Incoming::Catalog(state) => Some(state.window_stream),
        _ => None,
    });
    assert_eq!(windowed.last(), Some(true));
}

/// A window that is not on screen, with `panes` side by side.
fn hidden_window(panes: &[(&str, &str)]) -> Layout {
    let rows: Vec<serde_json::Value> = (panes.iter().enumerate())
        .map(|(index, (pane, name))| serde_json::json!({"pane":pane,"displayName":name,"left":index * 10,"top":0,"width":9,"height":24,"active":index == 0}))
        .collect();
    serde_json::from_value(
        serde_json::json!({"type":"layout","semanticWindowId":"other","windowName":"Logs",
        "currentWindow":false,"cols":80,"rows":24,"zoomed":false,"panes":rows}),
    )
    .unwrap()
}
fn published_ids(events: &mpsc::Receiver<Incoming>) -> Option<Vec<String>> {
    (events.try_iter())
        .filter_map(|event| match event {
            Incoming::Catalog(state) => Some(state.panes.iter().map(|p| p.id.clone()).collect()),
            _ => None,
        })
        .last()
}

/// #1007: with many-pane mode a pane killed in a window that is not on
/// screen stayed in the sidebar until that window was visited. The whole
/// session's stream followed the change in place and the catalog took it,
/// but the window in front published nothing: the list built from the
/// layout matched the one the follow had already trimmed.
#[test]
fn a_pane_closed_in_a_hidden_window_is_published_in_front() {
    let (mut local, events) = attached();
    let all = ["left", "right", "far", "gone"];
    let front = layout_of(&[("left", "Shell"), ("right", "Build")]);
    let behind = hidden_window(&[("far", "Tail"), ("gone", "Victim")]);
    let command = in_place(&local, vec![front.clone(), behind], &all, "left");
    local.command(command).unwrap();
    assert_eq!(published_ids(&events).unwrap(), all, "the first list");
    let behind = hidden_window(&[("far", "Tail")]);
    let command = in_place(&local, vec![front, behind], &all[..3], "left");
    local.command(command).unwrap();
    assert_eq!(ids(&local), all[..3]);
    assert_eq!(
        published_ids(&events),
        Some(all[..3].iter().map(|id| (*id).to_owned()).collect()),
        "the sidebar still lists the closed pane"
    );
}

/// #1007: a notice whose labels are not taken in front (it names another
/// selected pane, its layout still shows the closed pane, or its layout
/// lacks a pane of the set) still publishes the pane set the stream followed.
#[test]
fn a_followed_close_is_published_when_the_labels_are_not_taken() {
    let all = ["left", "right", "far", "gone"];
    let front = layout_of(&[("left", "Shell"), ("right", "Build")]);
    for (case, (selected, layouts)) in [
        (
            "right",
            vec![front.clone(), hidden_window(&[("far", "Tail")])],
        ),
        (
            "left",
            vec![
                front.clone(),
                hidden_window(&[("far", "Tail"), ("gone", "Victim")]),
            ],
        ),
        ("left", vec![front.clone()]),
    ]
    .into_iter()
    .enumerate()
    {
        let (mut local, events) = attached();
        let first = hidden_window(&[("far", "Tail"), ("gone", "Victim")]);
        let command = in_place(&local, vec![front.clone(), first], &all, "left");
        local.command(command).unwrap();
        assert!(published_ids(&events).is_some());
        let command = in_place(&local, layouts, &all[..3], selected);
        local.command(command).unwrap();
        assert_eq!(
            published_ids(&events),
            Some(all[..3].iter().map(|id| (*id).to_owned()).collect()),
            "case {case}: the closed pane was not published"
        );
        assert_eq!(local.state.selected_pane.as_deref(), Some("left"));
    }
}
