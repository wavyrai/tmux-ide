#![allow(clippy::unwrap_used)]
//! Card #885: switching to another session of the same machine only moves the
//! highlight. The sidebar's agent rows stay, under the new request, and no
//! session is read again. On v2.9.28 the switch forgot every agent row: the
//! sidebar emptied, showed "Refreshing agents…" and read every session again.
use super::super::super::quiet_link_fixture::{snapshot, target, window};
use super::*;
use herdr_client::tmux_daemon::{FleetCatalogSessions, Session};

fn session(live: &str, name: &str) -> Session {
    Session {
        live_session_id: live.into(),
        session_name: name.into(),
        workspace_name: Some(name.into()),
        pane_count: 1,
        window_count: None,
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    }
}
type Shown = Vec<(String, String, bool)>;
fn sidebar(local: &Local, when: &str) -> Shown {
    let publication = (local.state.workspace_fleet_agents.as_ref())
        .unwrap_or_else(|| panic!("{when}: the sidebar has no agent rows"));
    assert_eq!(
        publication.request, local.state.request,
        "{when}: the sidebar would not show rows of another request"
    );
    assert!(
        publication.roster.phase != home_agents::Phase::Loading,
        "{when}: Refreshing agents…"
    );
    (publication.roster.rows.iter())
        .map(|r| (r.key.clone(), r.name.clone(), r.available))
        .collect()
}

#[test]
fn switching_to_another_session_keeps_the_sidebar_agent_rows() {
    let (mut local, _events) = window(true);
    // Reads would start real workers; the window is behind until the end.
    local.foreground = false;
    let catalog = FleetCatalog {
        sessions: vec![FleetCatalogSessions {
            scope: target().scope,
            sessions: vec![session("$1", "fixture"), session("$2", "second")],
        }],
        ..snapshot()
    };
    local.agents.seed(&catalog, "local", "Local");
    local.agents.workspace_seeded = true;
    local.agent_tick().unwrap();
    observe_loading(&mut local.agents);
    let roster = local.agents.publication();
    local.publish_workspace_agents(roster);
    let before = sidebar(&local, "before");
    assert_eq!(before.len(), 2);

    let key = "second-session".to_owned();
    let second = Target {
        scope: target().scope,
        live: "$2".into(),
    };
    local.targets.insert(key.clone(), second.clone());
    local.open(8, key, None).unwrap();
    assert_eq!(local.state.request, 8);
    let opening = sidebar(&local, "while it opens");
    assert_eq!(
        opening.iter().map(|r| &r.1).collect::<Vec<_>>(),
        before.iter().map(|r| &r.1).collect::<Vec<_>>(),
        "the rows went while the session opened"
    );
    local.agent_tick().unwrap();
    assert_eq!(sidebar(&local, "a tick while it opens"), opening);

    // The session is open; the window is in front.
    local.stage = None;
    local.foreground = true;
    local.active = Some(Route {
        id: "route-2".into(),
        request: 8,
        target: second,
        workspace: "second".into(),
        window: None,
        notice: None,
        window_panes: Vec::new(),
    });
    local.agent_tick().unwrap();
    assert_eq!(
        sidebar(&local, "after the switch"),
        before,
        "the rows changed after the switch"
    );
    assert!(!local.agents.pool.busy(), "a session was read again");
}
