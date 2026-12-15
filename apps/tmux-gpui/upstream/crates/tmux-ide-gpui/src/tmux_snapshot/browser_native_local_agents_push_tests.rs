#![allow(clippy::unwrap_used)]
//! Card #979: pushed agent rows replace one session's rows with no read; a
//! push without rows reads that session only.
use super::super::quiet_link_fixture::{snapshot, window};
use super::super::tests::{agent, context};
use super::*;
use herdr_client::tmux_daemon::{
    AgentActivity, CatalogWatchWorker, FleetRegistry, ObservedNativePane, SavedMachine,
    SavedMachineRegistry,
};
use std::sync::{Arc, Mutex};

/// A live lane that pushes fleet changes, with `agents` already pushed.
fn lane(agents: Vec<PushedAgents>) -> CatalogWatchWorker {
    let lane = CatalogWatchWorker::detached(5);
    lane.push_detached(true);
    for agents in agents {
        lane.push_agents_detached(agents);
    }
    lane
}
fn rows(context: &Context, activity: AgentActivity) -> AgentObservation {
    AgentObservation {
        scope: context.scope.clone(),
        live_session_id: context.live.clone(),
        workspace_name: context.workspace.clone().unwrap(),
        project_name: "Project".into(),
        agents: vec![ObservedAgent {
            activity,
            native_identity: Some(ObservedNativePane {
                server_epoch: "0b7c2a3e-1d4f-4a5b-8c6d-7e8f9a0b1c2d".into(),
                pane_birth_id: "1".into(),
            }),
            ..agent()
        }],
    }
}
fn pushed(context: &Context, observation: Option<AgentObservation>) -> PushedAgents {
    PushedAgents {
        read_start: 6,
        scope: context.scope.clone(),
        live_session_id: context.live.clone(),
        workspace_name: context.workspace.clone().unwrap(),
        observation,
    }
}
/// The shown rows of the session `key`.
fn shown(gate: &Gate, key: &str) -> Option<AgentObservation> {
    gate.slots
        .iter()
        .find(|slot| slot.context.key == key)
        .and_then(|slot| match &slot.observed {
            Observed::Ready(value) => Some(value.clone()),
            _ => None,
        })
}
/// Home with rows read for the selected machine and one saved machine, each
/// behind a lane that pushes, with `selected` and `saved` already pushed.
fn fleet(
    selected: impl FnOnce(&Context) -> Vec<PushedAgents>,
    saved: impl FnOnce(&Context) -> Vec<PushedAgents>,
) -> (Local, Context, Context, mpsc::Receiver<Incoming>) {
    let (mut local, events) = window(false);
    let mut mine = context();
    mine.catalog_identity = snapshot().identity;
    let machine = SavedMachine {
        id: uuid::Uuid::new_v4().to_string(),
        label: "Saved".into(),
        ssh_target: "fixture.invalid".into(),
        expected_environment_id: None,
        enabled: true,
    };
    let mut registry = FleetRegistry::new(PathBuf::from("/nonexistent-agents-push/daemon.json"));
    registry
        .reconcile(
            SavedMachineRegistry {
                version: 1,
                machines: vec![machine.clone()],
            },
            "local",
        )
        .unwrap();
    let incarnation = registry
        .routes()
        .find(|(id, _, _)| *id == machine.id)
        .unwrap()
        .2;
    let mut theirs = context();
    theirs.machine = machine.id.clone();
    theirs.key = "saved-key".into();
    theirs.incarnation = Some(incarnation);
    let mut catalog = snapshot();
    catalog.identity = theirs.catalog_identity.clone();
    registry.set_watch(&machine.id, lane(saved(&theirs)));
    local
        .sources
        .install_test_lane(&snapshot(), lane(selected(&mine)));
    local.background_fleet.install_test_route(
        Arc::new(Mutex::new(registry)),
        &machine.id,
        incarnation,
    );
    local
        .background_fleet
        .install_test_catalog(&machine.id, catalog);
    let gate = &mut local.agents;
    gate.configure(
        vec![mine.clone(), theirs.clone()],
        2,
        false,
        0,
        Instant::now(),
    );
    // Both sessions were read once; no read runs or is due.
    gate.epoch = Some(uuid::Uuid::new_v4());
    for slot in &mut gate.slots {
        slot.observed = Observed::Ready(rows(&slot.context, AgentActivity::Running));
        slot.epoch = gate.epoch;
    }
    gate.due = None;
    gate.cycle = false;
    (local, mine, theirs, events)
}
/// The rows are not read: no batch starts, now or when the actor polls.
fn no_read(local: &mut Local) {
    assert!(local.agents.due.is_none(), "a read was scheduled");
    local.agents.poll(true, Instant::now());
    assert!(!local.agents.cycle, "the rows were read");
    assert!(!local.agents.pool.busy());
}

#[test]
fn pushed_rows_replace_each_machines_session_without_a_read() {
    let (mut local, mine, theirs, _events) = fleet(
        |mine| vec![pushed(mine, Some(rows(mine, AgentActivity::Waiting)))],
        |theirs| vec![pushed(theirs, Some(rows(theirs, AgentActivity::Idle)))],
    );
    local.selected_catalog_tick().unwrap();
    assert_eq!(
        shown(&local.agents, &mine.key),
        Some(rows(&mine, AgentActivity::Waiting)),
        "the selected machine's rows"
    );
    assert_eq!(
        shown(&local.agents, &theirs.key),
        Some(rows(&theirs, AgentActivity::Idle)),
        "the saved machine's rows"
    );
    assert!(local.agents.push_changed, "nothing to publish");
    no_read(&mut local);
}

#[test]
fn a_read_from_before_the_push_does_not_overwrite_it() {
    let (mut local, mine, _, _events) = fleet(
        |mine| vec![pushed(mine, Some(rows(mine, AgentActivity::Waiting)))],
        |_| Vec::new(),
    );
    let epoch = local.agents.epoch.unwrap();
    local.selected_catalog_tick().unwrap();
    assert!(
        !local
            .agents
            .apply(&mine.key, epoch, Ok(rows(&mine, AgentActivity::Running)))
    );
    assert_eq!(
        shown(&local.agents, &mine.key),
        Some(rows(&mine, AgentActivity::Waiting))
    );
}

#[test]
fn a_push_without_rows_reads_that_session_only() {
    let (mut local, mine, theirs, _events) = fleet(|mine| vec![pushed(mine, None)], |_| Vec::new());
    local.selected_catalog_tick().unwrap();
    assert!(local.agents.due.is_none(), "every session was asked for");
    assert_eq!(
        shown(&local.agents, &mine.key),
        Some(rows(&mine, AgentActivity::Running)),
        "the shown rows stay until the read"
    );
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-agents-push/daemon.json"));
    local
        .agents
        .sources
        .insert(mine.machine.clone(), source.clone());
    local.agents.sources.insert(theirs.machine.clone(), source);
    let keys: Vec<_> = local
        .agents
        .reread_requests()
        .into_iter()
        .map(|request| request.key)
        .collect();
    assert_eq!(keys, vec![mine.key.clone()]);
    assert!(local.agents.poll(true, Instant::now()));
    assert!(local.agents.cycle, "the session was not read");
    assert!(local.agents.reread.is_empty());
}

#[test]
fn a_push_for_a_session_not_shown_or_another_daemon_changes_nothing() {
    let (mut local, mine, _, _events) = fleet(
        |mine| {
            let mut other = mine.clone();
            other.live = format!("live-session.{}", "b".repeat(20));
            vec![pushed(&other, Some(rows(&other, AgentActivity::Waiting)))]
        },
        |_| Vec::new(),
    );
    local.selected_catalog_tick().unwrap();
    assert!(!local.agents.push_changed);
    let mut foreign = mine.catalog_identity.clone();
    foreign.instance_id = uuid::Uuid::new_v4().to_string();
    local.agents.pushed_rows(
        &mine.machine,
        &foreign,
        pushed(&mine, Some(rows(&mine, AgentActivity::Waiting))),
    );
    assert!(!local.agents.push_changed);
    assert_eq!(
        shown(&local.agents, &mine.key),
        Some(rows(&mine, AgentActivity::Running))
    );
}
