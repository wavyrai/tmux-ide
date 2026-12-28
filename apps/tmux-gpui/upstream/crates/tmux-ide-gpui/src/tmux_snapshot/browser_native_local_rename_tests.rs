#![allow(clippy::unwrap_used)]
use super::super::agents::quiet_link_fixture::{snapshot, window};
use super::*;
use herdr_client::tmux_daemon::{FleetCatalog, FleetCatalogSessions, Session};

fn home() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = window(false);
    let scope = ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: "11111111-1111-4111-8111-111111111111".into(),
    };
    let session = |name: &str, live: &str| Session {
        live_session_id: format!("live-session.{}", live.repeat(20)),
        session_name: name.into(),
        workspace_name: None,
        pane_count: 1,
        window_count: None,
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    };
    let catalog = FleetCatalog {
        servers: vec![ServerRegistration::Online {
            label: "default".into(),
            scope: scope.clone(),
        }],
        sessions: vec![FleetCatalogSessions {
            scope,
            sessions: vec![session("work", "a"), session("notes", "b")],
        }],
        ..snapshot()
    };
    local.receive_catalog(catalog, false).unwrap();
    local.cancel_registry();
    local.stage = None;
    (local, events)
}
fn fleet_name(local: &Local, at: usize) -> (String, String) {
    let session = &local.state.fleet.as_ref().unwrap().groups[0].sessions[at];
    (session.id.clone(), session.name.clone())
}
fn phase(local: &Local) -> RenamePhase {
    local.sessions.renames.publication().unwrap().phase
}
/// The daemon said yes: every place shows the new name, before the next list.
#[test]
fn a_renamed_session_shows_its_name_everywhere_at_once() {
    let (mut local, _events) = home();
    let (id, name) = fleet_name(&local, 0);
    let target = (local.targets.values())
        .find(|t| t.live.ends_with(if name == "work" { 'a' } else { 'b' }))
        .unwrap()
        .clone();
    local.show_renamed("local", &target, &id, "release");
    assert_eq!(fleet_name(&local, 0), (id, "release".into()));
    let labels = local.state.sessions.iter().map(|s| (&s.id, &*s.label));
    for (key, label) in labels {
        let renamed = local.targets[key].live == target.live;
        assert_eq!(label == "release", renamed, "{label}");
    }
    assert_eq!(
        local.sessions.tmux_names.get(&target.live).unwrap(),
        "release"
    );
}
#[test]
fn a_session_that_is_gone_is_not_renamed() {
    let (mut local, _events) = home();
    (local.rename_session("other".into(), "release".into())).unwrap();
    assert_eq!(phase(&local), RenamePhase::Failed(GONE.into()));
}
/// The daemon doesn't answer: the old name stays, and the person hears why.
#[test]
fn a_rename_without_an_answer_keeps_the_old_name() {
    let (mut local, _events) = home();
    let (id, name) = fleet_name(&local, 0);
    (local.rename_session(id.clone(), "release".into())).unwrap();
    assert_eq!(phase(&local), RenamePhase::Pending);
    // One at a time.
    (local.rename_session(id.clone(), "other".into())).unwrap();
    assert_eq!(
        local.sessions.renames.publication().unwrap().name,
        "release"
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    while phase(&local) == RenamePhase::Pending {
        assert!(Instant::now() < deadline, "no answer");
        local.rename_tick().unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(matches!(phase(&local), RenamePhase::Failed(_)));
    assert_eq!(fleet_name(&local, 0), (id, name));
}
