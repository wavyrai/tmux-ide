#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_daemon::SavedMachine;
fn profile() -> SavedMachine {
    SavedMachine {
        id: uuid::Uuid::new_v4().to_string(),
        label: "Fixture".into(),
        ssh_target: "fixture.invalid".into(),
        expected_environment_id: Some(uuid::Uuid::new_v4().to_string()),
        enabled: true,
    }
}
fn registry(profile: &SavedMachine) -> SavedMachineRegistry {
    SavedMachineRegistry {
        version: 1,
        machines: vec![profile.clone()],
    }
}
fn fleet() -> FleetRegistry {
    FleetRegistry::new(
        std::env::temp_dir().join(format!("absent-registry-{}", uuid::Uuid::new_v4())),
    )
}
fn incarnation(fleet: &FleetRegistry, id: &str) -> uuid::Uuid {
    fleet.routes().find(|(key, _, _)| *key == id).unwrap().2
}
#[test]
fn label_change_preserves_transport_but_target_and_pin_change_retire_it() {
    let mut fleet = fleet();
    let mut machine = profile();
    assert!(fleet.reconcile(registry(&machine), "local").unwrap());
    let old = incarnation(&fleet, &machine.id);
    assert!(!fleet.reconcile(registry(&machine), "local").unwrap());
    machine.label = "Renamed".into();
    assert!(fleet.reconcile(registry(&machine), "local").unwrap());
    assert_eq!(incarnation(&fleet, &machine.id), old);
    assert_eq!(fleet.routes().next().unwrap().1, "Renamed");
    machine.ssh_target = "replacement.invalid".into();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let retargeted = incarnation(&fleet, &machine.id);
    assert_ne!(retargeted, old);
    assert!(!fleet.current(&machine.id, old));
    machine.expected_environment_id = Some(uuid::Uuid::new_v4().to_string());
    fleet.reconcile(registry(&machine), "local").unwrap();
    assert_ne!(incarnation(&fleet, &machine.id), retargeted);
    fleet.invalidate().unwrap();
    assert_eq!(fleet.routes().count(), 0);
    assert!(!fleet.busy());
}
#[test]
fn disabling_removing_and_selecting_foreground_revoke_background_incarnation() {
    let mut fleet = fleet();
    let mut machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let old = incarnation(&fleet, &machine.id);
    machine.enabled = false;
    fleet.reconcile(registry(&machine), "local").unwrap();
    assert_eq!(fleet.routes().count(), 0);
    assert!(!fleet.current(&machine.id, old));
    machine.enabled = true;
    fleet.reconcile(registry(&machine), "local").unwrap();
    assert_ne!(incarnation(&fleet, &machine.id), old);
    fleet.reconcile(registry(&machine), &machine.id).unwrap();
    assert!(!fleet.current(&machine.id, old));
    assert_eq!(
        fleet.routes().map(|(id, _, _)| id).collect::<Vec<_>>(),
        ["local"]
    );
    fleet
        .reconcile(
            SavedMachineRegistry {
                version: 1,
                machines: vec![],
            },
            "local",
        )
        .unwrap();
    assert!(!fleet.busy());
    assert_eq!(fleet.routes().count(), 0);
}
#[test]
fn invalid_registry_revokes_previous_background_authority_before_error() {
    let mut fleet = fleet();
    let machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let old = incarnation(&fleet, &machine.id);
    let mut invalid = registry(&machine);
    invalid.machines.push(machine.clone());
    assert!(matches!(
        fleet.reconcile(invalid, "local"),
        Err(FleetRegistryError::Registry(_))
    ));
    assert!(!fleet.current(&machine.id, old));
    assert!(!fleet.busy());
    fleet.reconcile(registry(&machine), "local").unwrap();
    assert_ne!(incarnation(&fleet, &machine.id), old);
    // Repeated refreshes remain a single queued read, not implicit network work.
    for _ in 0..100 {
        fleet.refresh().unwrap();
    }
    fleet.invalidate().unwrap();
    assert!(!fleet.busy());
    assert!(fleet.poll().unwrap().is_empty());
}

#[test]
fn retry_retires_old_incarnation_and_stale_retries_cannot_replace_current_route() {
    let mut fleet = fleet();
    let machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let old = incarnation(&fleet, &machine.id);
    let next = fleet.retry(&machine.id, old).unwrap().unwrap();
    assert_ne!(old, next);
    assert!(!fleet.current(&machine.id, old));
    assert!(fleet.current(&machine.id, next));
    assert!(fleet.retry(&machine.id, old).unwrap().is_none());
    assert_eq!(incarnation(&fleet, &machine.id), next);
    fleet.invalidate().unwrap();
    assert!(fleet.retry(&machine.id, next).unwrap().is_none());
    assert!(!fleet.busy());
}

#[test]
fn disconnect_is_inert_until_explicit_retry_and_rejects_old_controls() {
    let mut fleet = fleet();
    let mut machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let old = incarnation(&fleet, &machine.id);
    let stopped = fleet.disconnect(&machine.id, old).unwrap().unwrap();
    assert_ne!(old, stopped);
    assert!(!fleet.current(&machine.id, old));
    assert!(fleet.disconnected(&machine.id));
    assert!(!fleet.busy());
    assert!(fleet.pool.incarnation(&machine.id).is_none());
    machine.label = "Renamed while disconnected".into();
    fleet.reconcile(registry(&machine), "local").unwrap();
    fleet.refresh().unwrap();
    assert!(fleet.poll().unwrap().is_empty());
    assert_eq!(incarnation(&fleet, &machine.id), stopped);
    assert!(!fleet.busy());
    assert!(fleet.retry(&machine.id, old).unwrap().is_none());
    assert!(fleet.disconnect(&machine.id, stopped).unwrap().is_none());
    let resumed = fleet.retry(&machine.id, stopped).unwrap().unwrap();
    assert_ne!(resumed, stopped);
    assert!(!fleet.disconnected(&machine.id));
    assert!(fleet.busy());
    assert!(fleet.disconnect(&machine.id, stopped).unwrap().is_none());
    fleet.invalidate().unwrap();
}

#[test]
fn changed_binding_revokes_disconnected_route_and_its_retry_authority() {
    let mut fleet = fleet();
    let mut machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let old = incarnation(&fleet, &machine.id);
    let stopped = fleet.disconnect(&machine.id, old).unwrap().unwrap();
    machine.ssh_target = "replacement.invalid".into();
    fleet.reconcile(registry(&machine), "local").unwrap();
    assert!(!fleet.disconnected(&machine.id));
    assert!(fleet.retry(&machine.id, stopped).unwrap().is_none());
    assert!(fleet.busy());
    fleet.invalidate().unwrap();
}

/// Card #876: a saved machine's push reaches the agent rows only for the
/// route as it is now: a replaced or disconnected route pushes nothing.
#[test]
fn agent_push_answers_only_for_the_current_route() {
    let mut fleet = fleet();
    let machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let current = incarnation(&fleet, &machine.id);
    let lane = crate::tmux_daemon::CatalogWatchWorker::detached(1);
    lane.push_detached(true);
    fleet.pool.set_watch(&machine.id, lane);
    assert_eq!(fleet.agent_push(&machine.id, current), (true, false));
    assert_eq!(
        fleet.agent_push(&machine.id, uuid::Uuid::new_v4()),
        (false, false),
        "a stale incarnation"
    );
    fleet.disconnect(&machine.id, current).unwrap();
    assert_eq!(
        fleet.agent_push(&machine.id, current),
        (false, false),
        "disconnected"
    );
    fleet.invalidate().unwrap();
}

#[test]
fn pushed_agent_rows_are_handed_over_only_for_the_current_route() {
    let pushed = || crate::tmux_daemon::PushedAgents {
        read_start: 9,
        scope: crate::tmux_handoff::ServerScope {
            server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
            generation: "6f1c1d0e-8a51-4b8e-9d2b-3c4f5a6b7c8d".into(),
        },
        live_session_id: "live-session.0123456789abcdef0123".into(),
        workspace_name: "tmux-ide".into(),
        observation: None,
    };
    let mut fleet = fleet();
    let machine = profile();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let current = incarnation(&fleet, &machine.id);
    let lane = crate::tmux_daemon::CatalogWatchWorker::detached(1);
    lane.push_detached(true);
    lane.push_agents_detached(pushed());
    fleet.pool.set_watch(&machine.id, lane);
    assert!(
        fleet
            .agent_changes(&machine.id, uuid::Uuid::new_v4())
            .is_empty(),
        "a stale incarnation"
    );
    fleet.disconnect(&machine.id, current).unwrap();
    assert!(
        fleet.agent_changes(&machine.id, current).is_empty(),
        "disconnected"
    );
    fleet.invalidate().unwrap();
    let mut fleet = self::fleet();
    fleet.reconcile(registry(&machine), "local").unwrap();
    let current = incarnation(&fleet, &machine.id);
    let lane = crate::tmux_daemon::CatalogWatchWorker::detached(1);
    lane.push_agents_detached(pushed());
    fleet.pool.set_watch(&machine.id, lane);
    assert_eq!(fleet.agent_changes(&machine.id, current), vec![pushed()]);
    fleet.invalidate().unwrap();
}

/// #937: "Use this machine" on a row that was replaced meanwhile takes nothing.
/// The row that stands there now asks its own question.
#[test]
fn only_the_current_row_accepts_a_different_machine() {
    let mut fleet = fleet();
    let machine = SavedMachine {
        ssh_target: format!("machine-{}.invalid", uuid::Uuid::new_v4().simple()),
        expected_environment_id: None,
        ..profile()
    };
    fleet.reconcile(registry(&machine), "local").unwrap();
    let source = || {
        let target = crate::tmux_ssh::SshTarget::parse(&machine.ssh_target).unwrap();
        CatalogSource::remote(target, None)
    };
    let first = source();
    assert!(first.machine_answers_fixture("one"));
    assert!(!first.machine_answers_fixture("another"));
    let old = incarnation(&fleet, &machine.id);
    let now = fleet.retry(&machine.id, old).unwrap().unwrap();
    for stale in [old, uuid::Uuid::new_v4()] {
        assert!(!fleet.accept_machine(&machine.id, stale, "another").unwrap());
        assert_eq!(source().proven_machine().as_deref(), Some("one"));
    }
    assert!(!fleet.accept_machine("local", now, "another").unwrap());
    assert!(fleet.accept_machine(&machine.id, now, "another").unwrap());
    assert_eq!(source().proven_machine().as_deref(), Some("another"));
    fleet.invalidate().unwrap();
}
