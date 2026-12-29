#![allow(clippy::unwrap_used)]
//! Card #888: after the local daemon restarts, Home's retry resumes the kept
//! catalog's lane. The actor must open that lane in the turn that releases
//! it. On main the lane was opened only by a later turn's poll with no step
//! in flight; the actor parked with no timer and nothing to wake it, so Home
//! stayed on "Reconnecting… attempt 2" until someone clicked.
use super::super::agents::quiet_link_fixture::{self, window};
use super::*;
use herdr_client::tmux_daemon::{CatalogWatchError, CatalogWatchWorker, FleetCatalog};

/// The local daemon's catalog with its tmux server online, so nothing reads
/// it again on a timer (`catalog_recheck_wait`).
fn online() -> FleetCatalog {
    let mut catalog = quiet_link_fixture::snapshot();
    catalog.servers = vec![ServerRegistration::Online {
        label: "default".into(),
        scope: quiet_link_fixture::target().scope,
    }];
    catalog
}

/// The lane's end, as a daemon that shuts down closes its events socket.
fn closed() -> DaemonError {
    DaemonError::CatalogWatch(Box::new(CatalogWatchError::Closed))
}

/// Runs the actor's turns on their own thread, as the app does, until
/// `done` holds after a turn. `None` if it did not within `limit`: the actor
/// parked with nothing to wake it.
fn turns_until(
    mut local: Local,
    limit: Duration,
    done: impl Fn(&Local) -> bool + Send + 'static,
) -> Option<String> {
    let (result, outcome) = mpsc::channel();
    let (commands, input) = mpsc::sync_channel::<Command>(1);
    std::thread::spawn(move || {
        local.turn(&input).unwrap();
        while !done(&local) {
            local.turn(&input).unwrap();
        }
        let _ = result.send(local.state.status.clone());
    });
    let status = outcome.recv_timeout(limit).ok();
    drop(commands);
    status
}

/// Home's lane drops on a daemon restart and its retry is due. No other
/// timer runs. The retry's outcome must still reach Home without a click.
#[test]
fn home_hears_back_from_its_retry_after_the_lane_drops() {
    let (mut local, _events) = window(false);
    local
        .sources
        .install_test_lane(&online(), CatalogWatchWorker::detached(5));
    local.selected_catalog_tick().unwrap();
    local.sources.fail_test_lane(closed());
    local.selected_catalog_tick().unwrap();
    assert!(local.sources.test_held(), "the lane did not drop");
    assert_eq!(local.state.status, RECONNECTING);
    local.home.retry_now(Instant::now());
    // Heard back: the lane resumed (recovery over), or it failed and the next
    // retry waits its backoff. While the released lane is pending, neither.
    let status = turns_until(local, Duration::from_secs(10), |local| {
        !local.home.active() || local.home.wait(Instant::now()).is_some()
    });
    assert!(
        status.is_some(),
        "the actor parked after its retry released the lane: Home stays on \"{RECONNECTING} attempt 2\""
    );
}

/// The same for an open session's lane: its own retry releases the kept
/// lane, and the retry's outcome must reach the session's recovery.
#[test]
fn a_session_hears_back_from_its_lane_retry_after_the_lane_drops() {
    let (mut local, _events) = window(true);
    local
        .sources
        .install_test_lane(&online(), CatalogWatchWorker::detached(5));
    local.selected_catalog_tick().unwrap();
    local.sources.fail_test_lane(closed());
    local.selected_catalog_tick().unwrap();
    assert!(local.sources.test_held(), "the lane did not drop");
    assert!(local.agents.lane.active(), "the session is not retrying");
    local.agents.lane.retry_now(Instant::now());
    let heard = turns_until(local, Duration::from_secs(10), |local| {
        !local.agents.lane.active() || local.agents.lane.wait(Instant::now()).is_some()
    });
    assert!(
        heard.is_some(),
        "the actor parked after the session's retry released the lane"
    );
}

/// A retry releases the kept lane only with no step in flight: the lane
/// opens only then, and the retry has given up its timer. A retry that ran
/// beside a registry read would leave the lane closed, with nothing to wake
/// the actor.
#[test]
fn a_retry_waits_for_a_step_in_flight() {
    for session in [false, true] {
        let (mut local, _events) = window(session);
        local
            .sources
            .install_test_lane(&online(), CatalogWatchWorker::detached(5));
        local.selected_catalog_tick().unwrap();
        local.sources.fail_test_lane(closed());
        local.selected_catalog_tick().unwrap();
        local.home.retry_now(Instant::now());
        local.agents.lane.retry_now(Instant::now());
        local.stage = Some(Stage::Machines { change: None });
        local.submitted = true;
        local.home_recovery_tick().unwrap();
        assert!(
            local.sources.test_held() && local.sources.test_releases() == 0,
            "released beside a step: {session}"
        );
        assert!(
            matches!(local.stage, Some(Stage::Machines { change: None })),
            "{session}"
        );
        local.stage = None;
        local.submitted = false;
        local.home_recovery_tick().unwrap();
        assert_eq!(
            local.sources.test_releases(),
            1,
            "never released: {session}"
        );
    }
}
