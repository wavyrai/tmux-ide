//! Card #979: a saved machine's lane pushes its catalog and agent rows; the
//! pool hands them over with no read and no full agent re-read.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_daemon::CatalogWatchWorker;
use crate::tmux_handoff::ServerScope;

fn route(pool: &mut FleetCatalogPool) -> CatalogWatchWorker {
    pool.insert(
        "saved".into(),
        CatalogSource::Local(
            std::env::temp_dir().join(format!("absent-fleet-{}", uuid::Uuid::new_v4())),
        ),
    )
    .unwrap();
    // As after its first read: nothing queued, a live pushed lane.
    let entry = pool.entries.get_mut("saved").unwrap();
    entry.queued = false;
    pool.queue.clear();
    let watch = CatalogWatchWorker::detached(7);
    watch.push_detached(true);
    watch
}
fn scope() -> ServerScope {
    ServerScope {
        server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
        generation: "6f1c1d0e-8a51-4b8e-9d2b-3c4f5a6b7c8d".into(),
    }
}
fn catalog() -> FleetCatalog {
    FleetCatalog {
        identity: CatalogIdentity {
            instance_id: "d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
            environment_id: None,
        },
        service_version: Some("2.9.31".into()),
        servers: vec![super::super::ServerRegistration::Online {
            label: "Default".into(),
            scope: scope(),
        }],
        sessions: Vec::new(),
    }
}

#[test]
fn a_pushed_catalog_is_the_routes_next_catalog_without_a_read() {
    let mut pool = FleetCatalogPool::default();
    let watch = route(&mut pool);
    watch.push_catalog_detached(8, catalog());
    pool.entries.get_mut("saved").unwrap().watch = Some(watch);
    let events = pool.poll().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].route_id, "saved");
    assert_eq!(events[0].result.as_ref().unwrap(), &catalog());
    let entry = &pool.entries["saved"];
    assert!(entry.worker.is_none(), "a pushed catalog started a read");
    assert!(pool.queue.is_empty());
    assert_eq!(
        pool.push("saved"),
        (true, false),
        "a pushed catalog asks the agent rows for no re-read"
    );
    assert!(pool.poll().unwrap().is_empty(), "handed over once");
    pool.shutdown().unwrap();
}

#[test]
fn pushed_agent_rows_are_handed_over_once_and_not_after_the_lane_failed() {
    let mut pool = FleetCatalogPool::default();
    let watch = route(&mut pool);
    let agents = pushed_agents();
    watch.push_agents_detached(agents.clone());
    pool.entries.get_mut("saved").unwrap().watch = Some(watch);
    assert!(pool.poll().unwrap().is_empty());
    assert_eq!(pool.take_agents("saved"), vec![agents.clone()]);
    assert!(pool.take_agents("saved").is_empty());
    assert_eq!(pool.push("saved"), (true, false));
    pool.entries["saved"]
        .watch
        .as_ref()
        .unwrap()
        .push_agents_detached(agents);
    pool.poll().unwrap();
    pool.entries.get_mut("saved").unwrap().watch_failed = true;
    assert!(pool.take_agents("saved").is_empty());
    assert!(pool.take_agents("absent").is_empty());
    pool.shutdown().unwrap();
}
fn pushed_agents() -> super::super::PushedAgents {
    super::super::PushedAgents {
        read_start: 9,
        scope: scope(),
        live_session_id: "live-session.0123456789abcdef0123".into(),
        workspace_name: "tmux-ide".into(),
        observation: None,
    }
}
