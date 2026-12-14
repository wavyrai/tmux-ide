#![allow(clippy::unwrap_used)]
//! Card #885, where the fleet meets the agent rows: a machine whose lane
//! ends (#887: its daemon restarted) is reconnecting, so its agent rows stay
//! as last known; once it answers, or if the user disconnects it, it is not.
use super::*;
use herdr_client::tmux_daemon::{
    CatalogIdentity, CatalogWatchError, Error as DaemonError, FleetCatalogEvent,
    SavedMachineRegistry,
};

fn catalog() -> FleetCatalog {
    FleetCatalog {
        service_version: None,
        identity: CatalogIdentity {
            instance_id: "daemon".into(),
            environment_id: None,
        },
        servers: vec![],
        sessions: vec![],
    }
}
fn deliver(gate: &mut Gate, result: Result<FleetCatalog, DaemonError>) {
    let incarnation = gate.labels["local"].1;
    gate.accept_catalog(FleetCatalogEvent {
        route_id: "local".into(),
        incarnation,
        result,
    });
}
fn reconnecting(gate: &Gate) -> (bool, bool) {
    let routes = gate.agent_routes().unwrap();
    let route = routes.iter().find(|r| r.machine == "local").unwrap();
    (route.reconnecting, route.catalog.is_some())
}

#[test]
fn a_machine_whose_lane_closes_is_reconnecting_until_it_answers() {
    let path = std::env::temp_dir().join(format!("absent-fleet-agents-{}", uuid::Uuid::new_v4()));
    let registry = SavedMachineRegistry {
        version: 1,
        machines: vec![],
    };
    let mut gate = Gate::default();
    gate.reconcile(Some(&path), registry.clone(), "selected")
        .unwrap();
    deliver(&mut gate, Ok(catalog()));
    assert_eq!(reconnecting(&gate), (false, true));
    // The daemon restarted: its lane ends with a Close frame.
    deliver(
        &mut gate,
        Err(DaemonError::CatalogWatch(Box::new(
            CatalogWatchError::Closed,
        ))),
    );
    assert_eq!(
        reconnecting(&gate),
        (true, true),
        "its last catalog stays, and it is being retried"
    );
    deliver(&mut gate, Ok(catalog()));
    assert_eq!(reconnecting(&gate), (false, true), "it answered");
    // A failure only the user can fix is not a reconnect.
    deliver(&mut gate, Err(DaemonError::RequestStatus(401)));
    assert_eq!(reconnecting(&gate), (false, true));
    gate.registry.unwrap().lock().unwrap().invalidate().unwrap();
}
