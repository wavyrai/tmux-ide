#![allow(clippy::unwrap_used)]
//! Card #979: a registry the daemon pushed is applied with no read; a
//! long-poll notice still reads it, as today.
use super::super::agents::quiet_link_fixture::window;
use super::*;
use herdr_client::tmux_daemon::{MachineWatchWorker, SavedMachine, SavedMachineRegistry};

fn registry() -> SavedMachineRegistry {
    SavedMachineRegistry {
        version: 1,
        machines: vec![SavedMachine {
            id: "8e2f6a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b".into(),
            label: "Studio".into(),
            ssh_target: "studio.local".into(),
            expected_environment_id: None,
            enabled: true,
        }],
    }
}

#[test]
fn a_pushed_registry_is_applied_without_a_read() {
    let (mut local, _events) = window(false);
    local
        .sources
        .install_test_watch(MachineWatchWorker::detached(Ok(Some(registry()))));
    local.watch_tick().unwrap();
    assert!(local.stage.is_none(), "the registry was read again");
    assert!(!local.registry_dirty);
    let shown = local.registry.publication();
    assert!(shown.available);
    assert_eq!(shown.machines.len(), 1);
    assert_eq!(shown.machines[0].label, "Studio");
}

#[test]
fn a_pushed_registry_during_a_step_is_read_after_it() {
    let (mut local, _events) = window(false);
    local.stage = Some(Stage::Machines { change: None });
    local
        .sources
        .install_test_watch(MachineWatchWorker::detached(Ok(Some(registry()))));
    local.watch_tick().unwrap();
    assert!(local.registry_dirty, "the push was lost");
    assert!(
        local.registry.publication().machines.is_empty(),
        "applied over a step"
    );
}

#[test]
fn a_long_poll_notice_reads_the_registry_as_today() {
    let (mut local, _events) = window(false);
    local
        .sources
        .install_test_watch(MachineWatchWorker::detached(Ok(None)));
    local.watch_tick().unwrap();
    assert!(
        matches!(local.stage, Some(Stage::Machines { change: None })),
        "no read"
    );
    assert!(local.registry.publication().machines.is_empty());
}
