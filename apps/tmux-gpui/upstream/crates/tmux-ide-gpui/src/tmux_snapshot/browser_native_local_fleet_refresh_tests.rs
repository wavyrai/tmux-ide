#![allow(clippy::unwrap_used)]
//! Cards #885 and #887: a saved machine whose daemon restarts is retried on
//! its own, and a Home reload leaves each machine's retry state alone.
use super::super::super::super::agents::quiet_link_fixture;
use super::*;
use herdr_client::tmux_daemon::{
    CatalogWatchWorker, FleetCatalogEvent, SavedMachine, SavedMachineRegistry,
};

fn saved_machine() -> SavedMachine {
    SavedMachine {
        id: uuid::Uuid::new_v4().to_string(),
        label: "Saved".into(),
        ssh_target: "fixture.invalid".into(),
        expected_environment_id: None,
        enabled: true,
    }
}

/// #887: the saved machine's lane ends with the daemon's Close frame, as on a
/// daemon restart. A try is scheduled, and when it falls due the machine is
/// tried again with no click: its row is no longer Disconnected.
#[test]
fn a_saved_machine_whose_daemon_restarts_is_retried_without_a_click() {
    let (mut local, _events) = quiet_link_fixture::window(false);
    let machine = saved_machine();
    let registry = SavedMachineRegistry {
        version: 1,
        machines: vec![machine.clone()],
    };
    local.registry_received(registry.clone()).unwrap();
    let handle = local.background_fleet.registry.clone().unwrap();
    let first = local.background_fleet.labels[&machine.id].1;
    handle
        .lock()
        .unwrap()
        .set_watch(&machine.id, CatalogWatchWorker::detached(5));
    handle
        .lock()
        .unwrap()
        .watch(&machine.id)
        .unwrap()
        .report_detached(true);
    local.fleet_tick().unwrap();
    assert!(
        local.background_fleet.failed.contains(&machine.id),
        "the lane did not end"
    );
    assert!(
        local.fleet_recovery_wait().is_some(),
        "no try is scheduled: the row stays Disconnected"
    );
    assert!(local.background_fleet.recovery.away(&machine.id).is_some());
    // The try falls due.
    local
        .background_fleet
        .recovery
        .0
        .get_mut(&machine.id)
        .unwrap()
        .due = Some(Instant::now());
    local.fleet_recovery_tick();
    let stage = local.stage.take();
    assert!(
        matches!(stage, Some(Stage::Machines { change: None })),
        "the due try read no registry"
    );
    local
        .completed(stage.unwrap(), CatalogResult::SavedMachines(registry))
        .unwrap();
    assert_ne!(
        local.background_fleet.labels[&machine.id].1, first,
        "the try did not start"
    );
    assert!(
        !local.background_fleet.failed.contains(&machine.id),
        "the row stays Disconnected"
    );
    assert_eq!(local.background_fleet.recovery.0[&machine.id].count, 1);
    handle.lock().unwrap().invalidate().unwrap();
}

/// A Home showing saved machine `selected`, with Local as its one background
/// route. Local's first read has finished, so nothing is queued for it.
fn reload_fixture() -> (Gate, PathBuf, uuid::Uuid) {
    let path = std::env::temp_dir().join(format!("absent-fleet-reload-{}", uuid::Uuid::new_v4()));
    let mut gate = Gate::default();
    gate.reconcile(Some(&path), empty(), "selected").unwrap();
    let incarnation = gate.labels["local"].1;
    let registry = gate.registry.clone().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while registry.lock().unwrap().poll().unwrap().is_empty() {
        assert!(Instant::now() < deadline, "the first read never finished");
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!gate.busy());
    (gate, path, incarnation)
}
fn empty() -> SavedMachineRegistry {
    SavedMachineRegistry {
        version: 1,
        machines: vec![],
    }
}
fn fail(gate: &mut Gate, incarnation: uuid::Uuid, error: DaemonError) {
    gate.accept_catalog(FleetCatalogEvent {
        route_id: "local".into(),
        incarnation,
        result: Err(error),
    });
}
fn reload(gate: &mut Gate, path: &PathBuf) {
    gate.refresh();
    gate.reconcile(Some(path), empty(), "selected").unwrap();
}

/// #885: a Home reload leaves a machine in its backoff alone: the same away
/// time, count and due try, no try started and no re-read queued.
#[test]
fn a_home_reload_keeps_another_machines_retry_state() {
    let (mut gate, path, incarnation) = reload_fixture();
    fail(&mut gate, incarnation, failure());
    let state = |gate: &Gate| {
        let attempt = &gate.recovery.0["local"];
        (gate.recovery.away("local"), attempt.count, attempt.due)
    };
    let before = state(&gate);
    assert!(before.0.is_some() && before.2.is_some());
    for _ in 0..3 {
        reload(&mut gate, &path);
        assert!(
            gate.recovery.0.contains_key("local"),
            "the reload reset its retry state"
        );
        assert_eq!(state(&gate), before, "the reload changed its retry state");
        assert_eq!(
            gate.labels["local"].1, incarnation,
            "the reload started a try"
        );
        assert!(!gate.busy(), "the reload re-read it");
        assert!(gate.failed.contains("local"));
    }
    gate.invalidate().unwrap();
}

/// A reload still tries a machine at once when its failure is one the
/// backoff never retries (here 503, no tmux server): the user asked for the
/// latest data.
#[test]
fn a_home_reload_still_tries_a_machine_with_no_backoff() {
    let (mut gate, path, incarnation) = reload_fixture();
    fail(&mut gate, incarnation, DaemonError::RequestStatus(503));
    assert!(gate.recovery.away("local").is_none());
    reload(&mut gate, &path);
    assert_ne!(gate.labels["local"].1, incarnation, "no try was started");
    assert!(!gate.failed.contains("local"));
    assert!(gate.busy(), "no read was queued");
    gate.invalidate().unwrap();
}

/// A reload re-reads a machine that is not failing.
#[test]
fn a_home_reload_rereads_a_healthy_machine() {
    let (mut gate, path, incarnation) = reload_fixture();
    reload(&mut gate, &path);
    assert_eq!(gate.labels["local"].1, incarnation);
    assert!(gate.busy(), "the reload did not re-read it");
    gate.invalidate().unwrap();
}

/// #937: a different machine answered under a background machine's name. Its
/// row offers that one; neither its Retry nor a registry read takes it.
#[test]
fn only_the_rows_own_button_takes_the_different_machine_it_was_told_of() {
    let (mut local, _events) = quiet_link_fixture::window(false);
    let machine = SavedMachine {
        ssh_target: format!("machine-{}.invalid", uuid::Uuid::new_v4().simple()),
        ..saved_machine()
    };
    let registry = SavedMachineRegistry {
        version: 1,
        machines: vec![machine.clone()],
    };
    local.registry_received(registry.clone()).unwrap();
    let source = || {
        let target = herdr_client::tmux_ssh::SshTarget::parse(&machine.ssh_target).unwrap();
        CatalogSource::remote(target, None)
    };
    let first = source();
    assert!(first.machine_answers_fixture("one"));
    assert!(!first.machine_answers_fixture("another"));
    // What the row's failed try leaves behind, and the buttons it then has.
    let offered = |local: &mut Local| {
        use herdr_client::tmux_ssh::{DiscoveryError, TransportError};
        let error = herdr_client::tmux_daemon::Error::Remote(Box::new(TransportError::Discovery(
            DiscoveryError::OtherMachine(Some("another".into())),
        )));
        let gate = &mut local.background_fleet;
        gate.failed.insert(machine.id.clone());
        let reason = fleet::Diagnostic::of(&error).unwrap();
        gate.reasons.insert(machine.id.clone(), reason);
        local.stage = None;
        let mut state = local.state.clone();
        state.fleet = serde_json::from_value(serde_json::json!({
            "groups": [{"id": "local", "label": "Local", "state": "ready",
                "conflict": false, "omittedSessions": 0, "sessions": []}],
            "omittedGroups": 0,
            "preferences": {"revision": 1, "phase": "ready", "error": null}
        }))
        .unwrap();
        let identity = local.catalog_identity.clone();
        (local.background_fleet)
            .project(&mut state, &local.machine_id, identity.as_ref())
            .unwrap();
        let fleet = state.fleet.unwrap();
        let row = fleet.groups.iter().find(|g| g.id == machine.id).unwrap();
        (row.retry.clone().unwrap(), row.accept.clone().unwrap())
    };
    let request = local.state.request;
    // Each token does its own button's work only.
    type Click = fn(u64, String, String) -> Command;
    let clicks: [Click; 3] = [
        |request, _, accept| Command::FleetRetry {
            request,
            retry: accept,
        },
        |request, accept, _| Command::FleetUseMachine { request, accept },
        |request, retry, _| Command::FleetRetry { request, retry },
    ];
    for click in clicks {
        let (retry, accept) = offered(&mut local);
        local.command(click(request, retry, accept)).unwrap();
        local.stage = None;
        local.registry_received(registry.clone()).unwrap();
        assert_eq!(source().proven_machine().as_deref(), Some("one"));
    }
    let (_, accept) = offered(&mut local);
    local
        .command(Command::FleetUseMachine { request, accept })
        .unwrap();
    local.stage = None;
    local.registry_received(registry).unwrap();
    assert_eq!(source().proven_machine().as_deref(), Some("another"));
}

/// #935, the owner's rule: a background machine that refused the sign-in is
/// tried once after a wake, and so is one whose name ssh gives changing answers
/// for; one whose host key is in doubt is not.
#[test]
fn a_wake_tries_a_background_machine_that_refused_the_sign_in_once() {
    use crate::tmux_snapshot::connection::network_watch;
    use herdr_client::tmux_ssh::{DiscoveryError, TransportError};
    for (refused, expected) in [
        (DiscoveryError::Authentication(Default::default()), true),
        (DiscoveryError::HostKey(Default::default()), false),
        (DiscoveryError::Unsettled, true),
    ] {
        let (mut local, _events) = quiet_link_fixture::window(false);
        let machine = saved_machine();
        local
            .registry_received(SavedMachineRegistry {
                version: 1,
                machines: vec![machine.clone()],
            })
            .unwrap();
        local.stage = None;
        let fail = |local: &mut Local, error| {
            let incarnation = local.background_fleet.labels[&machine.id].1;
            local.background_fleet.accept_catalog(FleetCatalogEvent {
                route_id: machine.id.clone(),
                incarnation,
                result: Err(DaemonError::Remote(Box::new(TransportError::Discovery(
                    error,
                )))),
            });
        };
        fail(&mut local, refused);
        local.sign_in_tick().unwrap();
        assert!(local.fleet_recovery_wait().is_none(), "tried at once");
        assert_eq!(local.sign_in_wait().is_some(), expected);
        network_watch::simulate_wake();
        local.sign_in_tick().unwrap();
        assert_eq!(
            local.fleet_recovery_wait(),
            expected.then_some(Duration::ZERO)
        );
        fail(
            &mut local,
            DiscoveryError::Authentication(Default::default()),
        );
        local.sign_in_tick().unwrap();
        assert!(local.fleet_recovery_wait().is_none(), "a second try");
    }
}
