//! Owner, 12 Nov 2026: a dropped stream comes back by itself, in an active or
//! inactive window, for as long as the window is open. The daemon had closed
//! streams with 1001 "daemon-shutdown" several times in two minutes while it
//! stayed up on the same port, after it rebuilt a tmux server owner.
use super::*;
use herdr_client::tmux_daemon::{CatalogIdentity, FleetCatalog, ServerRegistration};

fn delays(local: &mut Local, tries: usize) -> Vec<u128> {
    let before = Instant::now();
    local.reconnect_start().unwrap();
    let mut delays = vec![delay(local, before)];
    for _ in 1..tries {
        local.recovery.as_mut().unwrap().due = Some(Instant::now());
        local.reconnect_tick().unwrap();
        let before = Instant::now();
        local.reconnect_retry(Failure::Unreachable).unwrap();
        delays.push(delay(local, before));
    }
    delays
}

fn quiet_wait(local: &Local) -> u128 {
    let wait = local.home.quiet.wait(Instant::now()).unwrap();
    wait.as_millis()
}
/// Each wait is in the upper half of its ceiling (#935); a slow runner may
/// take a little off.
fn assert_spread(waits: &[u128], ceilings: &[u128]) {
    assert_eq!(waits.len(), ceilings.len());
    for (wait, ceiling) in waits.iter().zip(ceilings) {
        assert!(
            (ceiling / 2 - 200..=*ceiling).contains(wait),
            "{wait} ms is not a spread {ceiling} ms"
        );
    }
}

#[test]
fn the_first_try_is_at_once_and_a_local_daemon_is_retried_every_five_seconds_at_most() {
    let (mut local, _events) = attached();
    assert_eq!(
        delays(&mut local, 8),
        [0, 250, 500, 1000, 2000, 4000, 5000, 5000]
    );
}

#[test]
fn over_ssh_the_backoff_cap_stays_thirty_seconds() {
    let (mut local, _events) = attached();
    local.reconnect_start().unwrap();
    local.recovery.as_mut().unwrap().local_record = None;
    for _ in 0..12 {
        local.recovery.as_mut().unwrap().due = Some(Instant::now());
        local.reconnect_tick().unwrap();
        local.reconnect_retry(Failure::Unreachable).unwrap();
    }
    let before = Instant::now();
    local.reconnect_retry(Failure::Unreachable).unwrap();
    assert_eq!(delay(&local, before), 30000);
}

/// The owner's window was not the key window: 0.1.16 waited for a click.
#[test]
fn an_inactive_window_reconnects_without_being_activated() {
    let (mut local, _events) = attached();
    local.foreground = false;
    local.reconnect_start().unwrap();
    local.reconnect_tick().unwrap();
    assert!(
        matches!(local.stage, Some(Stage::Issue { .. })),
        "no lease was requested for the inactive window"
    );
    assert!(local.lease_allowed());
    // Losing focus during the try does not cancel it either.
    local.submitted = true;
    local
        .command(Command::Presence {
            active: false,
            revision: 1,
        })
        .unwrap();
    assert!(local.submitted);
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));
}

#[test]
fn an_inactive_window_still_gets_no_lease_for_a_new_open() {
    let (mut local, _events) = attached();
    local.foreground = false;
    assert!(!local.lease_allowed());
}

/// An inactive window never gets input authority, so its stream is back once
/// frames flow. The visit is still recorded only by an active window.
#[test]
fn a_live_stream_in_an_inactive_window_ends_the_reconnecting_badge() {
    let (mut local, events) = attached();
    local.catalog_identity = Some(CatalogIdentity {
        instance_id: "instance".into(),
        environment_id: Some("environment".into()),
    });
    local.foreground = false;
    local.reconnect_start().unwrap();
    let ready = |input_ready| Command::NativeTerminalReady {
        version: 1,
        id: "old-route".into(),
        request: 7,
        pane: "%2".into(),
        live_session_id: "$1".into(),
        generation: "generation".into(),
        presence_revision: 0,
        input_ready,
        coherent: true,
    };
    let route = |local: &mut Local| {
        let target = local.recovery.as_ref().unwrap().target.clone();
        local.active = Some(Route {
            id: "old-route".into(),
            request: 7,
            target,
            workspace: "fixture".into(),
            window: None,
            notice: None,
            window_panes: Vec::new(),
        });
    };
    route(&mut local);
    local.command(ready(false)).unwrap();
    assert!(local.recovery.is_none());
    let published = last_catalog(&events);
    assert_eq!(published.reconnect_attempt, None);
    assert_eq!(published.status, "Connected");
    assert!(local.preferences.visits.active_key().is_none());
    // An active window still waits for input.
    local.foreground = true;
    local.reconnect_start().unwrap();
    route(&mut local);
    local.command(ready(false)).unwrap();
    assert!(local.recovery.is_some());
    local.command(ready(true)).unwrap();
    assert!(local.recovery.is_none());
}

#[test]
fn no_number_of_failures_ends_recovery() {
    for failure in [Failure::Other, Failure::Identity, Failure::Away] {
        let (mut local, _events) = attached();
        local.reconnect_start().unwrap();
        for _ in 0..300 {
            local.reconnect_retry(failure).unwrap();
        }
        assert!(
            local.recovery.as_ref().is_some_and(Recovery::waiting),
            "{failure:?}"
        );
        assert_eq!(local.state.status, RECONNECTING);
        assert_eq!(local.state.surface, Surface::Workspace);
    }
}

/// daemon.json may name a new port or token after any failure, not only a
/// refused connection on the second try.
#[test]
fn every_failed_try_reads_the_daemon_record_again() {
    for failure in [Failure::Unreachable, Failure::Other, Failure::Identity] {
        let (mut local, _events) = attached();
        local.reconnect_start().unwrap();
        assert!(!local.recovery.as_ref().unwrap().rediscover_owner);
        local.reconnect_tick().unwrap();
        local.reconnect_retry(failure).unwrap();
        assert!(
            local.recovery.as_ref().unwrap().rediscover_owner,
            "{failure:?}"
        );
    }
}

fn offline(server: &str) -> ServerRegistration {
    ServerRegistration::Offline {
        label: "default".into(),
        server_id: server.into(),
    }
}
pub(super) fn online(server: &str, generation: &str) -> ServerRegistration {
    ServerRegistration::Online {
        label: "default".into(),
        scope: ServerScope {
            server_id: server.into(),
            generation: generation.into(),
        },
    }
}
/// Recovery in rediscovery, as after the daemon refused the old generation.
pub(super) fn rediscovering() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = attached();
    local.state.sessions = vec![Choice {
        id: "$1".into(),
        label: "work".into(),
        pane_count: Some(2),
        window_id: None,
        browser_icon: None,
        display_name_source: None,
        window_label: None,
        largest_window: None,
    }];
    local.reconnect_start().unwrap();
    local.reconnect_tick().unwrap();
    local.reconnect_retry(Failure::Other).unwrap();
    assert!(local.recovery.as_ref().unwrap().rebind.is_none());
    (local, events)
}

/// The owner's case: the daemon retired the server owner after one slow probe,
/// so the next catalog listed the server as offline. 0.1.16 emptied the window
/// ("Previous session identity changed or disappeared") and stopped.
#[test]
fn a_catalog_that_lists_the_server_offline_keeps_reconnecting() {
    for servers in [vec![offline("server")], vec![online("other", "g")], vec![]] {
        let (mut local, events) = rediscovering();
        local.catalog_servers(servers);
        assert!(local.reconnect_catalog().unwrap());
        assert!(local.recovery.as_ref().is_some_and(Recovery::waiting));
        let published = last_catalog(&events);
        assert_eq!(published.surface, Surface::Workspace);
        assert!(published.home_phase != HomePhase::Unavailable);
        assert_eq!(published.selected_session.as_deref(), Some("$1"));
        assert_eq!(published.status, RECONNECTING);
        assert!(published.reconnect_attempt.is_some());
    }
}

/// The same through the catalog's own entry point: with no server online it
/// used to leave the session for the "create a session" Home.
#[test]
fn a_catalog_with_no_online_server_keeps_reconnecting() {
    let (mut local, _events) = rediscovering();
    local.stage = None;
    local
        .receive_catalog(
            FleetCatalog {
                identity: CatalogIdentity {
                    instance_id: "instance".into(),
                    environment_id: Some("environment".into()),
                },
                service_version: None,
                servers: vec![offline("server")],
                sessions: Vec::new(),
            },
            true,
        )
        .unwrap();
    assert!(local.recovery.as_ref().is_some_and(Recovery::waiting));
    assert!(local.stage.is_none(), "left the session for another stage");
    assert_eq!(local.state.surface, Surface::Workspace);
    assert_eq!(local.state.status, RECONNECTING);
}

/// Another install's record cannot vouch for a server by id alone.
#[test]
fn an_unknown_daemon_listing_the_server_online_under_another_generation_is_not_trusted() {
    let (mut local, _events) = rediscovering();
    local.recovery.as_mut().unwrap().local_record =
        Some(PathBuf::from("/nonexistent-reconnect-test/another.json"));
    local.catalog_servers(vec![online("server", "another-generation")]);
    assert!(local.reconnect_catalog().unwrap());
    assert!(local.recovery.is_none());
    assert_eq!(
        local.state.status,
        "That session is gone or was replaced. Choose a session."
    );
}

/// A stream that was ready for a while starts over; one that drops again
/// right after its recovery continues that backoff.
#[test]
fn a_flapping_stream_continues_the_backoff_and_a_settled_one_starts_over() {
    let (mut local, _events) = attached();
    let target = local.active.as_ref().unwrap().target.clone();
    let recover = |local: &mut Local, tries: u32| {
        local.reconnect_start().unwrap();
        local.recovery.as_mut().unwrap().attempts = tries;
        local.active = Some(Route {
            id: "old-route".into(),
            request: 7,
            target: target.clone(),
            workspace: "fixture".into(),
            window: None,
            notice: None,
            window_panes: Vec::new(),
        });
        local
            .command(Command::NativeTerminalReady {
                version: 1,
                id: "old-route".into(),
                request: 7,
                pane: "%2".into(),
                live_session_id: "$1".into(),
                generation: "generation".into(),
                presence_revision: 0,
                input_ready: true,
                coherent: true,
            })
            .unwrap();
        assert!(local.recovery.is_none());
    };
    recover(&mut local, 3);
    let before = Instant::now();
    local.reconnect_start().unwrap();
    assert_eq!(delay(&local, before), 1000, "a flap restarted the backoff");
    recover(&mut local, 3);
    local.flap.age(Duration::from_secs(6));
    let before = Instant::now();
    local.reconnect_start().unwrap();
    assert_eq!(
        delay(&local, before),
        0,
        "a settled stream kept the backoff"
    );
}

/// A drop during a pane action or a session creation still reconnects. The
/// action is cancelled and never replayed; a creation keeps its uncertain id.
#[test]
fn a_drop_during_an_action_reconnects_without_replaying_it() {
    let (mut local, _events) = attached();
    let operation_id = uuid::Uuid::new_v4();
    local.stage = Some(Stage::Create {
        scope: local.active.as_ref().unwrap().target.scope.clone(),
        operation_id,
        name: "never replay".into(),
    });
    local.submitted = true;
    local.reconnect_start().unwrap();
    assert!(local.recovery.is_some());
    assert!(local.stage.is_none());
    assert_eq!(local.uncertain_create, Some(operation_id));
    assert_eq!(local.state.status, RECONNECTING);
    local.reconnect_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));
}

/// A Home that stopped on a failed load: nothing open, nothing recovering.
fn stopped_home() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = fixture();
    local.active = None;
    local.state.selected_session = None;
    local.state.selected_pane = None;
    local
        .unavailable_retrying("Session changed or is unavailable — refresh to retry")
        .unwrap();
    (local, events)
}

/// The daemon was not running when the app started, or launchd is bringing it
/// back: 0.1.16 showed "refresh to retry" until someone did.
#[test]
fn a_home_that_failed_to_load_keeps_looking_for_the_daemon_without_repainting() {
    let (mut local, events) = stopped_home();
    assert_eq!(
        last_catalog(&events).status,
        "Session changed or is unavailable — refresh to retry"
    );
    let mut waits = Vec::new();
    for _ in 0..5 {
        waits.push(quiet_wait(&local));
        // Not before it is due.
        local.quiet_tick().unwrap();
        assert!(local.stage.is_none());
        assert!(local.home.quiet.due_now());
        local.quiet_tick().unwrap();
        assert!(matches!(local.stage, Some(Stage::Servers)));
        assert!(local.home.quiet.probing());
        // The load failed again: nothing is published, the next one is scheduled.
        local.stage = None;
        local
            .quiet_failed(&herdr_client::tmux_daemon::Error::OwnerExited)
            .unwrap();
        assert!(events.try_recv().is_err(), "a quiet retry repainted Home");
    }
    assert_spread(&waits, &[1000, 2000, 4000, 5000, 5000]);
    // The daemon answered: Home starts over as after Refresh.
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    local.home_recovered();
    assert!(local.state.home_phase == HomePhase::Loading);
    assert!(local.home.quiet.wait(Instant::now()).is_none());
}

#[test]
fn only_a_stop_the_user_must_clear_or_navigation_ends_the_quiet_search() {
    // A stop only the user can clear.
    let (mut local, _events) = stopped_home();
    local.unavailable(UPDATE_APP).unwrap();
    assert!(local.home.quiet.wait(Instant::now()).is_none());
    // Navigation ends the search.
    let (mut local, _events) = stopped_home();
    local.home(8).unwrap();
    assert!(local.home.quiet.wait(Instant::now()).is_none());
    // A window that is no longer stopped does not probe.
    let (mut local, _events) = stopped_home();
    local.state.home_phase = HomePhase::Live;
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    assert!(local.stage.is_none());
    assert!(local.home.quiet.wait(Instant::now()).is_none());
}

pub(in super::super::super) fn build_machine() -> herdr_client::tmux_daemon::SavedMachine {
    herdr_client::tmux_daemon::SavedMachine {
        id: "11111111-1111-4111-8111-111111111111".into(),
        label: "Build".into(),
        ssh_target: "fixture.invalid".into(),
        expected_environment_id: None,
        enabled: true,
    }
}

/// A Home stopped on a failed load with a saved SSH machine selected, as
/// `stage_failed` leaves it. Its source is that machine.
#[cfg(unix)]
pub(in super::super::super) fn stopped_saved_machine() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = fixture();
    local.active = None;
    local.state.selected_session = None;
    local.state.selected_pane = None;
    let target = herdr_client::tmux_ssh::SshTarget::parse("fixture.invalid").unwrap();
    local.sources = NativeOwner::new(CatalogSource::remote(target, None));
    local.machine_id = build_machine().id;
    local.selected_profile = Some(build_machine());
    local
        .stage_failed(
            Stage::Servers,
            &herdr_client::tmux_daemon::Error::OwnerExited,
        )
        .unwrap();
    (local, events)
}

/// The quiet try for a saved machine reads the registry; `machines` is what
/// it answers. Returns whether a catalog read follows.
#[cfg(unix)]
fn verified(local: &mut Local, machines: Vec<herdr_client::tmux_daemon::SavedMachine>) -> bool {
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    assert!(
        matches!(local.stage, Some(Stage::VerifyProfile)),
        "a quiet try read the catalog before verifying the saved machine"
    );
    assert!(local.home.quiet.probing());
    assert!(local.registry.publication().pending);
    let stage = local.stage.take().unwrap();
    let registry = herdr_client::tmux_daemon::SavedMachineRegistry {
        version: 1,
        machines,
    };
    local
        .completed(stage, CatalogResult::SavedMachines(registry))
        .unwrap();
    matches!(local.stage, Some(Stage::Servers))
}

/// #853: with a saved SSH machine selected, a Home whose load failed stayed
/// on "refresh to retry" until someone refreshed (soak, 23 Nov: 180 s after
/// the link was back). It now reloads by itself, and each try verifies the
/// profile against the local registry before it reads the catalog.
#[cfg(unix)]
#[test]
fn a_saved_machine_home_that_failed_to_load_reloads_by_itself_after_verifying_its_profile() {
    let (mut local, events) = stopped_saved_machine();
    assert_eq!(
        last_catalog(&events).status,
        "Session changed or is unavailable — refresh to retry"
    );
    assert!(
        local.home.quiet.wait(Instant::now()).is_some(),
        "nothing reloads the saved machine's Home"
    );
    let mut waits = Vec::new();
    for _ in 0..6 {
        waits.push(quiet_wait(&local));
        assert!(verified(&mut local, vec![build_machine()]));
        // The catalog read failed again: the window stays, the next try waits.
        local.stage = None;
        local
            .quiet_failed(&herdr_client::tmux_daemon::Error::OwnerExited)
            .unwrap();
        assert_eq!(local.state.home_phase, HomePhase::Unavailable);
        assert!(local.selected_profile.is_some());
    }
    // An SSH try may start a connection: the cap is thirty seconds.
    assert_spread(&waits, &[1000, 2000, 4000, 8000, 16000, 30000]);
    // The machine answered: Home starts over, as after Refresh.
    assert!(verified(&mut local, vec![build_machine()]));
    local.home_recovered();
    assert_eq!(local.state.home_phase, HomePhase::Loading);
    assert!(local.home.quiet.wait(Instant::now()).is_none());
}

/// The local registry did not answer the quiet try: no catalog is read, the
/// window stays on the machine, and the next try is scheduled.
#[cfg(unix)]
#[test]
fn a_quiet_try_whose_registry_read_failed_reads_no_catalog_and_tries_again() {
    let (mut local, _events) = stopped_saved_machine();
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    let stage = local.stage.take().unwrap();
    assert!(matches!(stage, Stage::VerifyProfile));
    local
        .registry_stage_failed(&stage, herdr_client::tmux_daemon::Error::OwnerExited)
        .unwrap();
    assert!(local.stage.is_none());
    assert!(!local.home.quiet.probing());
    assert!(local.home.quiet.wait(Instant::now()).is_some());
    assert!(local.selected_profile.is_some());
    assert_eq!(local.state.home_phase, HomePhase::Unavailable);
    assert!(!local.registry.publication().pending);
    assert!(verified(&mut local, vec![build_machine()]));
    // A refresh's verification that fails retires the saved route, as before.
    let (mut local, _events) = stopped_saved_machine();
    local.home(9).unwrap();
    let stage = local.stage.take().unwrap();
    assert!(matches!(stage, Stage::VerifyProfile));
    local
        .registry_stage_failed(&stage, herdr_client::tmux_daemon::Error::OwnerExited)
        .unwrap();
    assert!(local.selected_profile.is_none());
    assert_eq!(local.machine_id, "local");
}

/// The same through the actor's own turn: the fixture's registry record does
/// not exist, so the quiet try's registry read fails for real.
#[cfg(unix)]
#[test]
fn the_actor_keeps_a_saved_machine_whose_quiet_verification_failed() {
    let (mut local, _events) = stopped_saved_machine();
    assert!(local.home.quiet.due_now());
    let (_commands, input) = mpsc::sync_channel(1);
    let before = Instant::now();
    // The registry read may fail within the turn that starts it, so only
    // where the turns end is checked, not whether a try is still running.
    local.turn(&input).unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while local.home.quiet.probing() && Instant::now() < deadline {
        local.turn(&input).unwrap();
    }
    assert!(!local.home.quiet.probing(), "the registry read never ended");
    // A try ran and failed: the next one is due a random 1 to 2 s later.
    // Counted from before the try, that is 1 s or more however long the turns
    // took. Had no try run, it would have been due already.
    let next = local.home.quiet.wait(before);
    assert!(
        next.is_some_and(|wait| wait >= Duration::from_secs(1)),
        "no quiet try ran: {next:?}"
    );
    // No catalog read of the unverified machine (other owners' reads, such
    // as preferences, may follow).
    assert!(!matches!(
        local.stage,
        Some(Stage::Servers | Stage::VerifyProfile)
    ));
    assert!(
        local.selected_profile.is_some(),
        "the window left the machine"
    );
}

/// The profile is read before every try, not once: a machine disabled,
/// removed or edited meanwhile (its SSH target, or the environment it must
/// answer as) is never read, and the window goes back to Local, as after a
/// refresh (#853 review, item 3).
#[cfg(unix)]
#[test]
fn a_saved_machine_disabled_or_removed_meanwhile_is_never_read_quietly() {
    let disabled = herdr_client::tmux_daemon::SavedMachine {
        enabled: false,
        ..build_machine()
    };
    let edited = herdr_client::tmux_daemon::SavedMachine {
        ssh_target: "other.invalid".into(),
        ..build_machine()
    };
    let pinned = herdr_client::tmux_daemon::SavedMachine {
        expected_environment_id: Some("22222222-2222-4222-8222-222222222222".into()),
        ..build_machine()
    };
    for machines in [vec![disabled], Vec::new(), vec![edited], vec![pinned]] {
        let (mut local, _events) = stopped_saved_machine();
        assert!(verified(&mut local, vec![build_machine()]));
        local.stage = None;
        local
            .quiet_failed(&herdr_client::tmux_daemon::Error::OwnerExited)
            .unwrap();
        // What is read next is the local catalog, never the machine's.
        verified(&mut local, machines);
        assert!(local.selected_profile.is_none());
        assert_eq!(local.machine_id, "local");
        assert!(matches!(
            local.sources.observation_source(),
            Ok(CatalogSource::Local(_))
        ));
        // The local read that follows is an ordinary one, not a quiet try.
        assert!(!local.home.quiet.probing());
    }
}

/// A window started for one SSH destination, with no local registry, also
/// keeps looking: only a saved machine has a profile to verify.
#[cfg(unix)]
#[test]
fn a_window_without_a_saved_machine_or_local_registry_also_reloads_quietly() {
    let (mut local, _events) = stopped_home();
    let target = herdr_client::tmux_ssh::SshTarget::parse("fixture.invalid").unwrap();
    local.sources = NativeOwner::new(CatalogSource::remote(target, None));
    local.local_record = None;
    local.registry_worker = None;
    local
        .unavailable_retrying("No online tmux servers")
        .unwrap();
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Servers)));
}

/// A restarted daemon writes a new record (a new port and token). The next
/// try then does not wait out its backoff: launchd bringing the daemon back
/// reconnects within the 50 ms tick, not up to five seconds later.
#[test]
fn a_rewritten_daemon_record_is_tried_at_once() {
    let dir = std::env::temp_dir().join(format!("tmux-ide-record-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let record = dir.join("daemon.json");
    let (mut local, _events) = attached();
    local.reconnect_start().unwrap();
    local.recovery.as_mut().unwrap().local_record = Some(record.clone());
    // The first try, with no record there (the daemon is gone).
    local.reconnect_tick().unwrap();
    local.reconnect_retry(Failure::Unreachable).unwrap();
    for _ in 0..6 {
        local.recovery.as_mut().unwrap().due = Some(Instant::now());
        local.reconnect_tick().unwrap();
        local.reconnect_retry(Failure::Unreachable).unwrap();
    }
    let tries = local.recovery.as_ref().unwrap().attempt();
    let due = local.recovery.as_ref().unwrap().due.unwrap();
    assert!(due > Instant::now() + Duration::from_secs(2));
    // Nothing changed: the backoff stands.
    local.reconnect_tick().unwrap();
    assert!(local.stage.is_none());
    // The daemon is back and wrote its record.
    std::fs::write(&record, b"{\"port\":1}").unwrap();
    local.reconnect_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));
    assert_eq!(local.recovery.as_ref().unwrap().attempt(), tries + 1);
    // The same record again is not a reason to hurry.
    local.reconnect_retry(Failure::Unreachable).unwrap();
    local.reconnect_tick().unwrap();
    assert!(local.stage.is_none());
    std::fs::remove_dir_all(&dir).unwrap();
}

/// The record that was there when the stream dropped is not a rewrite: a
/// flapping stream keeps its backoff.
#[test]
fn a_record_that_did_not_change_does_not_hurry_a_flapping_stream() {
    let dir = std::env::temp_dir().join(format!("tmux-ide-record-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let record = dir.join("daemon.json");
    std::fs::write(&record, b"{\"port\":1}").unwrap();
    let (mut local, _events) = attached();
    local.sources = NativeOwner::new(CatalogSource::Local(record.clone()));
    local.flap.recovered(4);
    local.reconnect_start().unwrap();
    assert_eq!(
        local.recovery.as_ref().unwrap().local_record,
        Some(record.clone())
    );
    local.reconnect_tick().unwrap();
    assert!(local.stage.is_none(), "tried before the backoff was over");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Coming back to the window is a reason to try now: over SSH the backoff may
/// be thirty seconds.
#[test]
fn activating_the_window_tries_at_once() {
    let (mut local, _events) = attached();
    local.foreground = false;
    local.reconnect_start().unwrap();
    local.recovery.as_mut().unwrap().due = Some(Instant::now() + Duration::from_secs(30));
    // Still inactive: the backoff stands.
    local
        .command(Command::Presence {
            active: false,
            revision: 1,
        })
        .unwrap();
    assert!(local.recovery.as_ref().unwrap().due.unwrap() > Instant::now());
    local
        .command(Command::Presence {
            active: true,
            revision: 2,
        })
        .unwrap();
    assert!(local.recovery.as_ref().unwrap().due.unwrap() <= Instant::now());
}

/// The 30 s an away server gets counts catalogs in a row. A daemon that
/// could not be reached in between said nothing about the server.
#[test]
fn the_away_limit_starts_over_after_any_other_failure() {
    let (mut local, _events) = rediscovering();
    local.catalog_servers(vec![offline("server")]);
    local.reconnect_catalog().unwrap();
    assert!(local.recovery.as_ref().unwrap().away_since.is_some());
    local.reconnect_retry(Failure::Away).unwrap();
    assert!(local.recovery.as_ref().unwrap().away_since.is_some());
    local.reconnect_retry(Failure::Unreachable).unwrap();
    assert!(local.recovery.as_ref().unwrap().away_since.is_none());
}

fn shares(local: &mut Local) {
    let target = local.recovery.as_ref().unwrap().target.clone();
    let stage = Stage::Open {
        target,
        preferred: Some("%2".into()),
    };
    local
        .stage_failed(stage, &herdr_client::tmux_daemon::Error::SharesWindows)
        .unwrap();
}

/// #1173: a window of the open session is linked into another session for a
/// while. The daemon opens no such session meanwhile, and the app went Home
/// on the first refusal. It keeps the session and tries again.
#[test]
fn an_open_session_that_shares_a_window_is_waited_for() {
    let (mut local, _events) = rediscovering();
    for _ in 0..3 {
        shares(&mut local);
        assert_eq!(local.state.surface, Surface::Workspace);
        assert_eq!(local.state.home_notice, None);
        assert!(local.recovery.as_ref().unwrap().waiting());
    }
    let recovery = local.recovery.as_mut().unwrap();
    recovery.shared_since = Some(Instant::now() - Duration::from_secs(29));
    shares(&mut local);
    assert_eq!(local.state.surface, Surface::Workspace);
    // Linked for good, or grouped: Home, which says why.
    let recovery = local.recovery.as_mut().unwrap();
    recovery.shared_since = Some(Instant::now() - Duration::from_secs(30));
    shares(&mut local);
    assert_eq!(local.state.surface, Surface::Home);
    assert!(local.recovery.is_none());
    let notice = local.state.home_notice.as_deref().unwrap();
    assert!(
        notice.contains("“work” shares windows with another tmux session"),
        "{notice}"
    );
}

#[test]
fn the_shared_limit_starts_over_after_any_other_failure() {
    let (mut local, _events) = rediscovering();
    shares(&mut local);
    let since = local.recovery.as_ref().unwrap().shared_since;
    assert!(since.is_some());
    shares(&mut local);
    assert_eq!(local.recovery.as_ref().unwrap().shared_since, since);
    local.reconnect_retry(Failure::Unreachable).unwrap();
    assert_eq!(local.recovery.as_ref().unwrap().shared_since, None);
}

/// A stream had a lease, so the sharing had ended by then. When that stream
/// drops before it is ready, a later refusal is a new one with its own 30 s.
#[test]
fn the_shared_limit_starts_over_after_a_stream_that_never_got_ready() {
    let (mut local, _events) = rediscovering();
    let target = local.recovery.as_ref().unwrap().target.clone();
    shares(&mut local);
    let recovery = local.recovery.as_mut().unwrap();
    recovery.shared_since = Some(Instant::now() - Duration::from_secs(30));
    local.stage = None;
    local.active = Some(Route {
        id: "reopened".into(),
        request: 7,
        target,
        workspace: "fixture".into(),
        window: None,
        notice: None,
        window_panes: Vec::new(),
    });
    local.reconnect_after(Cause::Closed).unwrap();
    shares(&mut local);
    assert_eq!(local.state.surface, Surface::Workspace);
    assert_eq!(local.state.home_notice, None);
    assert!(local.recovery.as_ref().unwrap().waiting());
}

/// Soak, inactive window: a pane split by another client left the window on
/// "Reconnecting… attempt 1" until it was activated. The stream's lease lacked
/// the new pane, and the fresh lease it asked for was only given in an active
/// window. An inactive window now reads the session's panes again as part of
/// the recovery, instead of asking for the old pane list once more.
#[test]
fn a_refresh_in_an_inactive_window_reads_the_panes_again_within_the_recovery() {
    let (mut local, _events) = attached();
    local.foreground = false;
    let target = local.active.as_ref().unwrap().target.clone();
    // The 1012 drop, then the rebind with the old pane list, which was issued.
    local.reconnect_start().unwrap();
    local.reconnect_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));
    local.stage = None;
    local.active = Some(Route {
        id: "rebound".into(),
        request: 7,
        target,
        workspace: "fixture".into(),
        window: None,
        notice: None,
        window_panes: Vec::new(),
    });
    let refresh = |id: &str, request| Command::NativeTerminalRefresh {
        id: id.into(),
        request,
        preferred_pane: Some("%9".into()),
    };
    // Not this route: nothing happens.
    local.command(refresh("another", 7)).unwrap();
    local.command(refresh("rebound", 6)).unwrap();
    assert!(local.active.is_some());
    local.command(refresh("rebound", 7)).unwrap();
    assert!(local.recovery.is_some(), "the refresh was dropped");
    let recovery = local.recovery.as_ref().unwrap();
    assert!(
        recovery.rebind.is_none(),
        "the old pane list would be leased again"
    );
    assert_eq!(recovery.pane.as_deref(), Some("%9"));
    assert!(recovery.due.unwrap() <= Instant::now());
    local.reconnect_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Servers)));
    assert_eq!(local.state.surface, Surface::Workspace);
}

/// A daemon that answers but no longer knows the generation (it restarted, or
/// rebuilt the server owner) is news, not a failure to wait out: the catalog
/// is read at once. In the soak a killed daemon was back for five seconds
/// before the window was, because this step waited out the whole backoff.
#[test]
fn a_daemon_that_no_longer_knows_the_generation_is_rediscovered_at_once() {
    let (mut local, _events) = attached();
    local.reconnect_start().unwrap();
    // The daemon was gone for a while.
    for _ in 0..6 {
        local.recovery.as_mut().unwrap().due = Some(Instant::now());
        local.reconnect_tick().unwrap();
        local.reconnect_retry(Failure::Unreachable).unwrap();
    }
    local.recovery.as_mut().unwrap().due = Some(Instant::now());
    local.reconnect_tick().unwrap();
    // It is back and refuses the old generation.
    local.reconnect_retry(Failure::Other).unwrap();
    assert!(local.recovery.as_ref().unwrap().rebind.is_none());
    assert!(local.recovery.as_ref().unwrap().due.unwrap() <= Instant::now());
    local.reconnect_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Servers)));
    // A failure of the rediscovery itself backs off as before.
    let before = Instant::now();
    local.reconnect_retry(Failure::Other).unwrap();
    assert_eq!(delay(&local, before), 5000);
}

/// Review N3: every rediscovery try used to ask the background fleet to retry
/// every failed saved machine, every 5 s for as long as the daemon stayed
/// away. One recovery asks once.
#[test]
fn a_recovery_asks_the_fleet_to_retry_its_machines_once() {
    let (mut local, _events) = attached();
    local.reconnect_start().unwrap();
    local.recovery.as_mut().unwrap().rebind = None;
    let mut refreshes = 0;
    for _ in 0..4 {
        local.recovery.as_mut().unwrap().due = Some(Instant::now());
        local.reconnect_tick().unwrap();
        refreshes += usize::from(local.background_fleet.take_refresh_request());
        local.reconnect_retry(Failure::Unreachable).unwrap();
    }
    assert_eq!(refreshes, 1);
}

/// Review of #395: a close the daemon sends restarts the backoff of a
/// recovery already under way; that restart is a new episode and asks the
/// fleet again.
#[test]
fn a_fresh_restart_of_the_same_recovery_asks_the_fleet_again() {
    let (mut local, _events) = attached();
    local.reconnect_after(Cause::ServerRetired).unwrap();
    local.reconnect_tick().unwrap();
    assert!(local.background_fleet.take_refresh_request());
    local.reconnect_retry(Failure::Unreachable).unwrap();
    assert!(local.recovery.is_some());
    // A stream of the same recovery opened again and the daemon closed it.
    let (mut fresh, _more) = attached();
    local.active = fresh.active.take();
    assert!(local.active.is_some());
    local.reconnect_after(Cause::ServerRetired).unwrap();
    assert_eq!(
        local.recovery.as_ref().unwrap().attempts,
        0,
        "not a fresh start"
    );
    local.recovery.as_mut().unwrap().due = Some(Instant::now());
    local.reconnect_tick().unwrap();
    assert!(
        local.background_fleet.take_refresh_request(),
        "the new episode did not ask the fleet"
    );
}

#[cfg(unix)]
#[path = "browser_native_local_saved_quiet_tests.rs"]
mod saved_quiet;
