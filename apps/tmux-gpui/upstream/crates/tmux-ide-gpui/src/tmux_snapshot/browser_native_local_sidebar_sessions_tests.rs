//! #1154: the sidebar lists each session once, from the states the catalog
//! itself publishes. Until a session is opened, a choice's id is its selection
//! and not the session's live id, which a state made by hand gets wrong.
use super::*;
use crate::tmux_snapshot::browser_ui::sidebar;
use herdr_client::tmux_daemon::{CatalogIdentity, FleetCatalog, FleetCatalogSessions, Session};

fn catalog(machine: &str, server: &ServerRegistration, names: &[&str]) -> FleetCatalog {
    let ServerRegistration::Online { scope, .. } = server else {
        unreachable!()
    };
    let session = |name: &&str| Session {
        live_session_id: live(machine, name),
        session_name: (*name).into(),
        workspace_name: None,
        pane_count: 1,
        window_count: Some(1),
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    };
    FleetCatalog {
        service_version: None,
        identity: CatalogIdentity {
            instance_id: format!("instance-{machine}"),
            environment_id: Some(format!("environment-{machine}")),
        },
        servers: vec![server.clone()],
        sessions: vec![FleetCatalogSessions {
            scope: scope.clone(),
            sessions: names.iter().map(session).collect(),
        }],
    }
}
fn live(machine: &str, name: &str) -> String {
    format!("live-session.{:a<20}", format!("{machine}{name}"))
}
fn published(events: &mpsc::Receiver<Incoming>) -> State {
    (events.try_iter())
        .filter_map(|event| match event {
            Incoming::Catalog(state) => Some(*state),
            _ => None,
        })
        .last()
        .unwrap()
}
/// The sidebar's machines and sessions, in order.
fn listed(state: &State) -> Vec<String> {
    (sidebar::rows(state).into_iter())
        .filter(|row| matches!(row.kind, sidebar::Kind::Heading | sidebar::Kind::Machine))
        .map(|row| row.label)
        .collect()
}
fn selected(state: &State) -> Vec<String> {
    (sidebar::rows(state).into_iter())
        .filter(|row| row.selected)
        .map(|row| row.label)
        .collect()
}

#[test]
fn home_lists_each_session_once_before_anything_is_opened() {
    let (mut local, events) = fixture();
    let server = registration();
    let mut receive = |names: &[&str]| {
        local
            .receive_catalog(catalog("local", &server, names), true)
            .unwrap();
        published(&events)
    };
    let state = receive(&["api", "web"]);
    assert_eq!(state.surface, Surface::Home);
    assert_eq!(state.selected_session, None);
    assert_eq!(state.sessions.len(), 2);
    assert_eq!(listed(&state), ["api", "web"]);
    // One is made, one is closed.
    assert_eq!(
        listed(&receive(&["api", "new", "web"])),
        ["api", "new", "web"]
    );
    assert_eq!(listed(&receive(&["new", "web"])), ["new", "web"]);
}

#[test]
fn each_session_stays_listed_once_while_one_opens_and_back_on_home() {
    let (mut local, events) = fixture();
    let server = registration();
    let sessions = || catalog("local", &server, &["api", "web"]);
    local.receive_catalog(sessions(), true).unwrap();
    let mut state = published(&events);
    // A click shows the workspace before the catalog answers it.
    state.surface = Surface::Workspace;
    assert_eq!(listed(&state), ["api", "web"]);
    let key = state.sessions[1].id.clone();
    local.open(1, key, None).unwrap();
    let state = published(&events);
    assert_eq!(state.selected_session, Some(live("local", "web")));
    assert_eq!(listed(&state), ["web", "api"], "the one opening leads");
    assert_eq!(selected(&state), ["web"]);
    // The mark of an attached terminal goes before the choice.
    let mut attached = state.clone();
    for session in &mut attached.fleet.as_mut().unwrap().groups[0].sessions {
        session.active = session.name == "api";
    }
    assert_eq!(selected(&attached), ["api"]);
    local.home(2).unwrap();
    local.receive_catalog(sessions(), true).unwrap();
    let state = published(&events);
    assert_eq!(state.surface, Surface::Home);
    assert_eq!(listed(&state), ["api", "web"]);
}

#[test]
fn another_machines_session_of_the_same_name_is_listed_once_there_too() {
    let (mut local, events) = fixture();
    local
        .background_fleet
        .lists_machine("spark", catalog("spark", &registration(), &["web"]));
    local
        .receive_catalog(catalog("local", &registration(), &["api", "web"]), true)
        .unwrap();
    let state = published(&events);
    assert_eq!(listed(&state), ["Local", "api", "web", "spark", "web"]);
}
