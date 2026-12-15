#![allow(clippy::unwrap_used)]
//! Card #979: the selected lane's pushed catalog replaces the kept one with
//! no read.
use super::*;

fn source() -> CatalogSource {
    CatalogSource::Local(PathBuf::from("/nonexistent-selected-push-fixture"))
}
fn kept() -> FleetCatalog {
    FleetCatalog {
        service_version: Some("2.9.31".into()),
        identity: herdr_client::tmux_daemon::CatalogIdentity {
            instance_id: "e01ce8ee-74d8-40d0-9a59-a096050a6ade".into(),
            environment_id: None,
        },
        servers: vec![],
        sessions: vec![],
    }
}
fn changed() -> FleetCatalog {
    FleetCatalog {
        servers: vec![ServerRegistration::Offline {
            label: "Work".into(),
            server_id: format!("tmux-server.{}", "f".repeat(32)),
        }],
        ..kept()
    }
}
fn pushed(read_start: u64, catalog: FleetCatalog) -> Gate {
    let mut gate = Gate::default();
    gate.seed(&kept());
    let lane = CatalogWatchWorker::detached(5);
    lane.push_detached(true);
    lane.push_catalog_detached(read_start, catalog);
    gate.watch = Some(lane);
    gate
}

#[test]
fn a_pushed_catalog_replaces_the_kept_one_without_a_read() {
    let mut gate = pushed(6, changed());
    let notice = gate.poll(&source(), true, true).unwrap();
    assert!(matches!(notice, Some(Notice::Changed(ref c)) if *c == changed()));
    assert!(gate.reader.is_none(), "the catalog was read");
    assert!(!gate.dirty);
    assert_eq!(gate.last, Some(changed()));
    assert_eq!(gate.cursor, Some(6), "the push is the cursor's base");
    assert!(gate.poll(&source(), true, true).unwrap().is_none());
    assert!(gate.reader.is_none());
}

#[test]
fn a_push_drops_a_read_it_covers_and_keeps_a_later_one() {
    for (started, kept_read) in [(Some(5), false), (Some(6), false), (Some(7), true)] {
        let mut gate = pushed(6, changed());
        gate.reader = Some(CatalogWorker::spawn_source(source()).unwrap());
        gate.reading_from = started;
        gate.dirty = true;
        gate.poll(&source(), true, true).unwrap();
        assert_eq!(gate.reader.is_some(), kept_read, "a read from {started:?}");
        // A covered read is no longer owed; a later one still is.
        assert_eq!(gate.dirty, kept_read, "dirty after a read from {started:?}");
    }
}

#[test]
fn a_push_for_another_daemon_or_while_ineligible_changes_nothing() {
    let mut other = changed();
    other.identity.instance_id = uuid::Uuid::new_v4().to_string();
    let mut gate = pushed(6, other);
    assert!(gate.poll(&source(), true, true).unwrap().is_none());
    assert_eq!(gate.last, Some(kept()));
    // A step in flight: the push waits for it.
    let mut gate = pushed(6, changed());
    assert!(gate.poll(&source(), true, false).unwrap().is_none());
    assert_eq!(gate.last, Some(kept()));
    assert!(matches!(
        gate.poll(&source(), true, true).unwrap(),
        Some(Notice::Changed(_))
    ));
}
