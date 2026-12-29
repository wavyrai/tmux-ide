#![allow(clippy::unwrap_used)]
use super::*;
fn snapshot() -> FleetCatalog {
    FleetCatalog {
        service_version: None,
        identity: herdr_client::tmux_daemon::CatalogIdentity {
            instance_id: uuid::Uuid::new_v4().to_string(),
            environment_id: None,
        },
        servers: vec![],
        sessions: vec![],
    }
}
#[test]
fn hidden_home_cancels_read_lane_without_replacing_the_source() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    gate.seed(&snapshot());
    gate.reader = Some(CatalogWorker::spawn_source(source.clone()).unwrap());
    assert!(gate.poll(&source, false, false).unwrap().is_none());
    assert!(gate.reader.is_none());
    assert!(gate.watch.is_none());
    assert!(gate.dirty);
    assert!(gate.last.is_some());
    assert!(gate.poll(&source, true, false).unwrap().is_none());
    assert!(gate.reader.is_none() && gate.watch.is_none());
}
#[test]
fn generation_change_discards_old_notifications_and_owner_shutdown_revokes_seed() {
    let mut gate = Gate::default();
    let old = snapshot();
    gate.seed(&old);
    gate.dirty = true;
    gate.failure = Some(herdr_client::tmux_daemon::Error::IdentityChanged);
    let new = snapshot();
    gate.seed(&new);
    assert!(!gate.dirty && gate.failure.is_none());
    assert_eq!(gate.last.as_ref().unwrap().identity, new.identity);
    let owner = Owner::new(CatalogSource::Local(PathBuf::from(
        "/nonexistent-selected-watch-fixture",
    )));
    owner.seed_catalog(&old).unwrap();
    owner.shutdown().unwrap();
    assert!(owner.seed_catalog(&new).is_err());
    assert!(owner.0.lock().unwrap().catalog.last.is_none());
}
/// A drop keeps the catalog and its cursor and connects again only when
/// Home's retry is due; the retry then resumes after the cursor.
#[test]
fn a_dropped_lane_waits_for_the_retry_then_resumes() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    gate.seed(&snapshot());
    gate.cursor = Some(41);
    gate.reader = Some(CatalogWorker::spawn_source(source.clone()).unwrap());
    gate.drop_link();
    assert!(gate.reader.is_none() && gate.watch.is_none());
    assert!(gate.dirty, "a read lost to the drop is read again after it");
    assert!(gate.last.is_some() && gate.cursor == Some(41));
    assert!(gate.poll(&source, true, true).unwrap().is_none());
    assert!(gate.watch.is_none(), "nothing connects before the retry");
    assert!(gate.release());
    assert!(gate.recovering && !gate.held);
    assert!(!gate.release(), "one release per drop");
    // The retry starts a watch. This fixture's path has no daemon, so the
    // watch's thread fails, and it may have failed by the time the same poll
    // asks it: then the poll reports that failure and drops the watch. Either
    // is a watch that was started; which one the test sees is only timing.
    let notice = gate.poll(&source, true, true).unwrap();
    assert!(
        gate.watch.is_some() || matches!(notice, Some(Notice::Failed(_))),
        "the retry connects again"
    );
}
/// #1095: a lane whose daemon runs no tmux server is not acknowledged, but the
/// connection is back: Home stops saying that it reconnects.
#[test]
fn a_lane_without_an_acknowledgement_ends_a_reconnect() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    gate.seed(&snapshot());
    gate.recovering = true;
    let lane = CatalogWatchWorker::detached(0);
    lane.unacknowledged_detached();
    gate.watch = Some(lane);
    assert!(matches!(
        gate.poll(&source, true, true).unwrap(),
        Some(Notice::Resumed)
    ));
    assert!(!gate.recovering && gate.watch.is_some());
}
/// With no kept catalog there is nothing to resume: Home reads from scratch.
#[test]
fn a_reset_lane_cannot_resume() {
    let mut gate = Gate::default();
    gate.seed(&snapshot());
    gate.cursor = Some(41);
    gate.reset();
    gate.drop_link();
    assert!(!gate.release());
    assert!(gate.cursor.is_none());
}
/// The cursor is the start of the last completed read, never a sequence the
/// catalog may not reflect yet.
#[test]
fn the_cursor_is_the_start_of_the_last_completed_read() {
    let mut gate = Gate::default();
    gate.seed(&snapshot());
    gate.read_started(Some(7));
    assert_eq!(gate.cursor, None, "not before the read completes");
    gate.read_completed();
    assert_eq!(gate.cursor, Some(7));
    // A read lost to a drop never moves the cursor.
    gate.read_started(Some(9));
    gate.reader = Some(
        CatalogWorker::spawn_source(CatalogSource::Local(PathBuf::from(
            "/nonexistent-selected-watch-fixture",
        )))
        .unwrap(),
    );
    gate.drop_link();
    gate.read_completed();
    assert_eq!(gate.cursor, Some(7));
    // A read with no live lane keeps the older cursor.
    gate.read_started(None);
    gate.read_completed();
    assert_eq!(gate.cursor, Some(7));
}
/// Through poll: the cursor is the lane's sequence when the read was
/// submitted, even when the lane moves on before the read completes; a read
/// started on a lane that isn't live never sets one (review of #362: P07, P08).
#[test]
fn poll_samples_the_cursor_before_the_read_not_after() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    let snapshot = snapshot();
    gate.seed(&snapshot);
    gate.watch = Some(CatalogWatchWorker::detached(5));
    gate.dirty = true;
    // A change lands the moment the read is submitted, before poll returns:
    // sampling after the submit would record 6.
    gate.advance_after_submit = Some(6);
    assert!(gate.poll(&source, true, true).unwrap().is_none());
    assert!(gate.reader.is_some(), "the read was submitted");
    assert_eq!(gate.watch.as_ref().unwrap().read_start(), Some(6));
    gate.reader.take();
    gate.on_read(Ok(CatalogResult::FleetCatalog(snapshot.clone())))
        .unwrap();
    assert_eq!(gate.cursor, Some(5), "the read reflects 5, not 6");
    // A lane that isn't live gives no cursor for the next read.
    gate.watch.as_ref().unwrap().cancel();
    gate.dirty = true;
    gate.poll(&source, true, true).unwrap();
    gate.reader.take();
    gate.on_read(Ok(CatalogResult::FleetCatalog(snapshot)))
        .unwrap();
    assert_eq!(gate.cursor, Some(5));
}

fn away(servers: Vec<ServerRegistration>) -> FleetCatalog {
    FleetCatalog {
        servers,
        ..snapshot()
    }
}
fn registered(online: bool) -> ServerRegistration {
    if online {
        ServerRegistration::Online {
            label: "default".into(),
            scope: ServerScope {
                server_id: "server".into(),
                generation: "generation".into(),
            },
        }
    } else {
        ServerRegistration::Offline {
            label: "default".into(),
            server_id: "other".into(),
        }
    }
}

/// Soak, 12 Nov 2026: the tmux server was killed and started again. The
/// 2.9.22 daemon listed it offline, the app showed "Create a local session to
/// begin", and nothing read the catalog again until someone refreshed.
/// Without any server online the wait ends at 30 s (#1095): this read may be
/// the only thing that finds a machine's next first session.
#[test]
fn a_catalog_with_a_server_away_reads_itself_again_with_a_growing_wait() {
    for (servers, expected) in [
        (vec![registered(false)], [5, 10, 20, 30, 30, 30]),
        (
            vec![registered(true), registered(false)],
            [5, 10, 20, 40, 60, 60],
        ),
        (vec![], [5, 10, 20, 30, 30, 30]),
    ] {
        let mut gate = Gate::default();
        gate.seed(&away(servers));
        let start = Instant::now();
        assert!(!gate.recheck_due(start), "read again at once");
        let mut waits = Vec::new();
        let mut now = start;
        for _ in 0..6 {
            let wait = gate.recheck_wait(now).unwrap();
            waits.push(wait.as_secs());
            assert!(!gate.recheck_due(now + wait - Duration::from_millis(1)));
            now += wait;
            assert!(gate.recheck_due(now));
        }
        assert_eq!(waits, expected);
    }
}

#[test]
fn a_catalog_with_every_server_online_is_never_read_again_by_the_clock() {
    let mut gate = Gate::default();
    assert!(!gate.recheck_due(Instant::now()), "no catalog is kept");
    gate.seed(&away(vec![registered(true)]));
    let now = Instant::now();
    assert!(!gate.recheck_due(now));
    assert!(!gate.recheck_due(now + Duration::from_secs(3600)));
    assert!(gate.recheck_wait(now).is_none());
}

/// #1081: a Mac without a tmux server has no lane to wait for. Its list is
/// read after one second, from the moment it is known, then with a wait that
/// grows to five seconds, until a server is online.
#[test]
fn a_mac_without_a_tmux_server_is_read_by_the_clock_without_a_lane() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    gate.seed(&away(vec![]));
    gate.read_by_clock();
    let mut now = Instant::now();
    // Due without another poll: the actor may park first.
    assert!(gate.recheck_wait(now).is_some());
    let mut waits = Vec::new();
    for _ in 0..5 {
        let wait = gate.recheck_wait(now).unwrap();
        waits.push(wait.as_millis().div_ceil(1000));
        assert!(!gate.recheck_due(now + wait - Duration::from_millis(1)));
        now += wait;
        assert!(gate.recheck_due(now));
    }
    assert_eq!(waits, [1, 2, 4, 5, 5]);
    assert!(gate.poll(&source, true, true).unwrap().is_none());
    assert!(gate.watch.is_none(), "a lane opened without a server");
    // After a failed read there is no lane to resume: a full read.
    gate.drop_link();
    assert!(!gate.release());
    // Servers that changed during a fresh read are a failure here too.
    let changed = herdr_client::tmux_daemon::Error::ServerChanged;
    assert!(matches!(
        gate.on_read(Err(changed)).unwrap(),
        Some(Notice::Failed(_))
    ));
    // A server is online: the lane is back.
    let mut back = away(vec![registered(true), registered(false)]);
    back.identity = gate.last.as_ref().unwrap().identity.clone();
    gate.seed(&back);
    assert!(gate.poll(&source, true, true).unwrap().is_none());
    assert!(gate.watch.is_some(), "no lane for an online server");
}

/// The actor does not park until a poll could open the lane: a step in flight
/// keeps that due, and every other poll ends it, so the actor never spins.
#[test]
fn a_kept_list_without_a_lane_is_due_until_a_poll_could_open_it() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    let list = away(vec![registered(true)]);
    gate.seed(&list);
    assert!(gate.lane_due);
    gate.poll(&source, true, false).unwrap();
    assert!(gate.lane_due && gate.watch.is_none(), "lost during a step");
    gate.poll(&source, true, true).unwrap();
    assert!(!gate.lane_due && gate.watch.is_some());
    gate.seed(&list);
    assert!(!gate.lane_due, "it has its lane");
    // Nothing shows the list, or the lane waits for Home's retry.
    gate.poll(&source, false, false).unwrap();
    gate.seed(&list);
    gate.poll(&source, false, false).unwrap();
    assert!(!gate.lane_due && gate.watch.is_none());
    gate.drop_link();
    gate.seed(&list);
    gate.poll(&source, true, true).unwrap();
    assert!(!gate.lane_due && gate.watch.is_none());
    // Without a tmux server there is no lane to open.
    let mut empty = away(vec![]);
    empty.identity = list.identity.clone();
    gate.seed(&empty);
    assert!(gate.lane_due);
    gate.read_by_clock();
    assert!(!gate.lane_due);
    gate.seed(&empty);
    assert!(!gate.lane_due);
}

/// The count belongs to what is away now, and to a window that shows it.
#[test]
fn a_changed_catalog_or_a_hidden_window_starts_the_wait_over() {
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-selected-watch-fixture"));
    let mut gate = Gate::default();
    gate.seed(&away(vec![registered(false)]));
    let now = Instant::now();
    gate.recheck_due(now);
    assert!(gate.recheck_due(now + Duration::from_secs(5)));
    assert_eq!(
        gate.recheck_wait(now + Duration::from_secs(5))
            .unwrap()
            .as_secs(),
        10
    );
    // Hidden: nothing is due, and the actor is not woken for it.
    assert!(gate.poll(&source, false, false).unwrap().is_none());
    assert!(gate.recheck_wait(Instant::now()).is_none());
    // The server came back in a read: the next away server waits 5 s again.
    gate.recheck_due(Instant::now());
    let mut back = away(vec![registered(true), registered(false)]);
    back.identity = gate.last.as_ref().unwrap().identity.clone();
    assert!(matches!(
        gate.on_read(Ok(CatalogResult::FleetCatalog(back))).unwrap(),
        Some(Notice::Changed(_))
    ));
    assert!(gate.recheck.is_none());
    // A due read is asked for through the same quiet lane as a change.
    gate.recheck = Some((Instant::now(), 0));
    gate.held = true;
    assert!(gate.poll(&source, true, true).unwrap().is_none());
    assert!(gate.reader.is_some(), "the due read was not started");
}
