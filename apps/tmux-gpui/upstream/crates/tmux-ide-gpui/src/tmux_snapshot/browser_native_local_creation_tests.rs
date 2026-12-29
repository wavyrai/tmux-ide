use super::*;
use crate::tmux_snapshot::browser::NewSessionFrom;
use herdr_client::tmux_daemon::{
    CatalogAction, CatalogIdentity, CreateOutcome, CreatedSession, FleetCatalog,
    FleetCatalogSessions,
};

fn created() -> (CreatedSession, FleetCatalog) {
    let server = registration();
    let ServerRegistration::Online { scope, .. } = &server else {
        unreachable!()
    };
    let generation = uuid::Uuid::new_v4().to_string();
    let live = format!("live-session.{}", "a".repeat(20));
    let receipt = CreatedSession {
        operation_id: uuid::Uuid::new_v4().to_string(),
        daemon_instance_id: generation.clone(),
        outcome: CreateOutcome::Created,
        live_session_id: Some(live.clone()),
        fleet_session_id: "session.0123456789abcdef".into(),
        workspace_name: "fixture".into(),
        display_name: "Fixture".into(),
    };
    let catalog = FleetCatalog {
        service_version: None,
        identity: CatalogIdentity {
            instance_id: generation,
            environment_id: None,
        },
        servers: vec![server.clone()],
        sessions: vec![FleetCatalogSessions {
            scope: scope.clone(),
            sessions: vec![Session {
                live_session_id: live,
                session_name: "Fixture".into(),
                workspace_name: None,
                pane_count: 1,
                window_count: None,
                last_activity: None,
                favicon: None,
                largest_window_pane_count: None,
            }],
        }],
    };
    (receipt, catalog)
}

#[test]
fn receipt_opens_only_the_exact_created_session() {
    let (mut local, _events) = fixture();
    let (receipt, mut catalog) = created();
    let mut other = catalog.sessions[0].sessions[0].clone();
    other.live_session_id = format!("live-session.{}", "b".repeat(20));
    catalog.sessions[0].sessions.insert(0, other);
    local
        .local_creation_catalog(receipt.clone(), catalog)
        .unwrap();
    assert_eq!(local.state.surface, Surface::Workspace);
    assert_eq!(local.state.selected_session, receipt.live_session_id);
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
    assert!(local.uncertain_create.is_none());
}

#[test]
fn receipt_never_guesses_after_owner_or_catalog_changes() {
    for case in 0..5 {
        let (mut local, _events) = fixture();
        let (mut receipt, mut catalog) = created();
        match case {
            0 => catalog.identity.instance_id = uuid::Uuid::new_v4().to_string(),
            1 => catalog.sessions.clear(),
            2 => catalog.sessions.push(catalog.sessions[0].clone()),
            3 => catalog.servers.clear(),
            _ => receipt.live_session_id = None,
        }
        let operation = uuid::Uuid::parse_str(&receipt.operation_id).unwrap();
        local.local_creation_catalog(receipt, catalog).unwrap();
        assert_eq!(local.state.surface, Surface::Home);
        assert_eq!(local.state.home_phase, HomePhase::Unavailable);
        assert_eq!(local.uncertain_create, Some(operation));
        assert!(local.stage.is_none());
        // It looks again by itself.
        assert!(local.home_recovery_wait().is_some(), "case {case}");
    }
}

/// #1084: the created session was not listed in time. Home looks again by
/// itself, and once it lists the session the warning ends, so that another
/// session can be created. Until then it stays.
#[test]
fn a_created_session_that_is_listed_later_ends_the_warning() {
    for failed in [false, true] {
        let (mut local, _events) = fixture();
        let (receipt, catalog) = created();
        let operation = uuid::Uuid::parse_str(&receipt.operation_id).unwrap();
        let mut early = catalog.clone();
        early.sessions[0].sessions[0].live_session_id = format!("live-session.{}", "b".repeat(20));
        if failed {
            let proof = no_servers::proof();
            let stage = Stage::LocalCatalog { proof, receipt };
            local
                .local_creation_failed(stage, herdr_client::tmux_daemon::Error::ServerChanged)
                .unwrap();
        } else {
            local
                .local_creation_catalog(receipt, early.clone())
                .unwrap();
        }
        assert_eq!(local.state.home_phase, HomePhase::Unavailable);
        assert!(local.home_recovery_wait().is_some());
        assert_eq!(
            local.state.status,
            "Your new session is not in the list yet. Tmux IDE keeps looking for it."
        );
        // Someone else's session, on a server that came and went, says nothing.
        local.receive_catalog(early.clone(), false).unwrap();
        assert_eq!(local.uncertain_create, Some(operation));
        early.servers.clear();
        early.sessions.clear();
        local.receive_catalog(early, false).unwrap();
        assert_eq!(local.uncertain_create, Some(operation));
        assert!(!matches!(local.stage, Some(Stage::LocalProve)));
        // Listed twice is no answer either.
        let mut twice = catalog.clone();
        twice.sessions.push(catalog.sessions[0].clone());
        local.receive_catalog(twice, false).unwrap();
        assert_eq!(local.uncertain_create, Some(operation));
        local.receive_catalog(catalog, false).unwrap();
        assert!(local.uncertain_create.is_none());
        assert_eq!(local.state.home_phase, HomePhase::Live);
        assert_eq!(local.state.status, "Sessions ready");
    }
}

/// The wait looks for the session the receipt names.
#[test]
fn the_catalog_after_a_creation_waits_for_the_created_session() {
    let (receipt, _) = created();
    let live = receipt.live_session_id.clone();
    let proof = no_servers::proof();
    let action = Stage::LocalCatalog { proof, receipt }.action();
    assert!(matches!(
        action,
        CatalogAction::LocalSessionCatalog { live_session_id, .. } if live_session_id == live
    ));
}

/// Another machine's list says nothing about a session made on this Mac.
#[test]
fn another_machines_list_does_not_end_the_warning() {
    let (mut local, _events) = fixture();
    let (receipt, catalog) = created();
    let operation = uuid::Uuid::parse_str(&receipt.operation_id).unwrap();
    let mut early = catalog.clone();
    early.sessions.clear();
    local.local_creation_catalog(receipt, early).unwrap();
    local.machine_id = "remote".into();
    local.receive_catalog(catalog.clone(), false).unwrap();
    assert_eq!(local.uncertain_create, Some(operation));
    local.machine_id = "local".into();
    local.receive_catalog(catalog, false).unwrap();
    assert!(local.uncertain_create.is_none());
}

/// A later creation whose outcome is not known keeps its own warning.
#[test]
fn a_listed_session_does_not_end_the_warning_of_another_creation() {
    let (mut local, _events) = fixture();
    let (receipt, catalog) = created();
    let mut early = catalog.clone();
    early.sessions.clear();
    local.local_creation_catalog(receipt, early).unwrap();
    let another = uuid::Uuid::new_v4();
    local.uncertain_create = Some(another);
    local.receive_catalog(catalog, false).unwrap();
    assert_eq!(local.uncertain_create, Some(another));
}

#[test]
fn empty_catalog_proves_only_foreground_local_creation() {
    for case in 0..4 {
        let (mut local, _events) = fixture();
        let (_, mut catalog) = created();
        catalog.servers.clear();
        catalog.sessions.clear();
        match case {
            1 => local.foreground = false,
            2 => local.machine_id = "remote".into(),
            3 => local.uncertain_create = Some(uuid::Uuid::new_v4()),
            _ => {}
        }
        local.receive_catalog(catalog, false).unwrap();
        assert_eq!(matches!(local.stage, Some(Stage::LocalProve)), case == 0);
        assert!(local.state.local_session_create.is_none());
    }
}

#[test]
fn local_creation_preempts_background_preferences() {
    let (mut local, _events) = fixture();
    local.stage = Some(Stage::Preferences { change: None });
    local
        .preempt_background_preference(&Command::CreateLocalSession {
            request: 0,
            action: uuid::Uuid::new_v4().to_string(),
        })
        .unwrap();
    assert!(local.stage.is_none());
    local.create_local_session(0, "unproven".into()).unwrap();
    assert!(local.stage.is_none());
}

#[test]
fn foreground_server_selection_preempts_registry_refresh() {
    let (mut local, _events) = fixture();
    local.catalog_servers(vec![registration()]);
    let selection = token(&local);
    local.read_registry();
    local
        .command(Command::FleetServer {
            request: 1,
            selection,
        })
        .unwrap();
    assert_eq!(local.state.request, 1);
    assert!(local.state.selected_server.is_some());
    assert!(local.stage.is_none());
}

#[test]
fn workspace_server_selection_retires_terminal_view_and_admits_creation() {
    for valid in [false, true] {
        let (mut local, _events) = fixture();
        local.catalog_servers(vec![registration()]);
        let selection = if valid {
            token(&local)
        } else {
            "stale-server".into()
        };
        local.state.surface = Surface::Workspace;
        local.state.selected_session = Some("existing-session".into());
        local.state.input_ready = true;
        local
            .command(Command::FleetServer {
                request: 1,
                selection,
            })
            .unwrap();
        if valid {
            assert_eq!(local.state.surface, Surface::Home);
            assert_eq!(local.state.request, 1);
            assert!(local.state.selected_session.is_none());
            assert!(!local.state.input_ready);
            assert!(local.state.selected_server.is_some());
            local.new_session(2, NewSessionFrom::Selected).unwrap();
            assert_eq!(local.state.request, 2);
            assert!(local.stage.is_some(), "the click was dropped");
        } else {
            // The click is answered with a list to choose from.
            assert_eq!(local.state.surface, Surface::Home);
            assert_eq!(local.state.request, 1);
            assert!(local.state.selected_server.is_none());
        }
    }
}

/// The answer to a first session was lost, so nothing says whether it is
/// there. A person who asks for the list may create one again; a session that
/// was made and isn't listed yet still stops that.
#[test]
fn asking_for_the_list_ends_the_doubt_about_a_first_session() {
    for unlisted in [false, true] {
        let (mut local, _events) = fixture();
        if unlisted {
            let (receipt, mut early) = created();
            early.sessions.clear();
            local.local_creation_catalog(receipt, early).unwrap();
        } else {
            local.uncertain_create = Some(uuid::Uuid::new_v4());
        }
        local.home(1).unwrap();
        assert_eq!(local.uncertain_create.is_some(), unlisted);
    }
}

#[cfg(unix)]
#[path = "browser_native_local_no_servers_tests.rs"]
mod no_servers;
