//! Card #979: pushed frames are parsed only on a granted lane.
use super::*;
use crate::tmux_daemon::push_wire::fixtures::*;

fn granted(grant: crate::tmux_daemon::PushGrant) -> CatalogEvents {
    let mut lane = lane().granted(grant);
    hello(&mut lane);
    assert_eq!(
        receive(&mut lane, ack()).unwrap(),
        CatalogEventEffect::Invalidate
    );
    lane
}
fn text(frame: &str) -> Value {
    serde_json::from_str(frame).unwrap()
}
const BOTH: crate::tmux_daemon::PushGrant = crate::tmux_daemon::PushGrant {
    catalog: true,
    agents: true,
    machines: false,
};

#[test]
fn without_a_grant_pushed_frames_retire_the_lane_as_today() {
    for frame in [FLEET_CATALOG, AGENTS_CHANGED] {
        let mut lane = live();
        assert!(matches!(
            receive(&mut lane, text(frame)),
            Err(CatalogEventError::Frame)
        ));
        assert!(matches!(
            receive(&mut lane, change(11, "fleet-catalog")),
            Err(CatalogEventError::Retired)
        ));
    }
    // A global catalog change still invalidates.
    let mut lane = live();
    assert_eq!(
        receive(&mut lane, change(11, "fleet-catalog")).unwrap(),
        CatalogEventEffect::Invalidate
    );
}

#[test]
fn with_the_catalog_grant_a_global_change_marks_the_catalog_dirty() {
    let mut lane = granted(BOTH);
    assert_eq!(
        receive(&mut lane, change(11, "fleet-catalog")).unwrap(),
        CatalogEventEffect::Dirty { sequence: 11 }
    );
    assert_eq!(
        receive(&mut lane, change(12, "workspace-catalog")).unwrap(),
        CatalogEventEffect::Dirty { sequence: 12 }
    );
    // A gap still invalidates: changes were missed.
    assert_eq!(
        receive(&mut lane, change(14, "fleet-catalog")).unwrap(),
        CatalogEventEffect::Invalidate
    );
    // Only the agents grant: catalog changes invalidate as today.
    let mut lane = granted(crate::tmux_daemon::PushGrant {
        catalog: false,
        ..BOTH
    });
    assert_eq!(
        receive(&mut lane, change(11, "fleet-catalog")).unwrap(),
        CatalogEventEffect::Invalidate
    );
    assert!(matches!(
        receive(&mut lane, text(FLEET_CATALOG)),
        Err(CatalogEventError::Frame)
    ));
}

#[test]
fn a_granted_lane_hands_over_the_pushed_catalog_and_its_null() {
    let mut lane = granted(BOTH);
    let CatalogEventEffect::Catalog {
        read_start,
        catalog: Some(catalog),
    } = receive(&mut lane, text(FLEET_CATALOG)).unwrap()
    else {
        panic!("a pushed catalog");
    };
    assert_eq!(read_start, 41);
    assert_eq!(catalog.sessions[0].1.len(), 2);
    assert_eq!(
        receive(&mut lane, text(FLEET_CATALOG_NULL)).unwrap(),
        CatalogEventEffect::Catalog {
            read_start: 42,
            catalog: None
        }
    );
    // Not journaled: the lane's sequence does not move.
    assert_eq!(lane.sequence(), 10);
}

#[test]
fn a_granted_lane_hands_over_one_sessions_agents() {
    let mut lane = granted(BOTH);
    let CatalogEventEffect::Agents(agents) = receive(&mut lane, text(AGENTS_CHANGED)).unwrap()
    else {
        panic!("pushed agents");
    };
    assert_eq!(agents.live_session_id, "live-session.0123456789abcdef0123");
    assert_eq!(agents.observation.unwrap().agents.len(), 2);
    let CatalogEventEffect::Agents(agents) = receive(&mut lane, text(AGENTS_CHANGED_NULL)).unwrap()
    else {
        panic!("pushed agents");
    };
    assert_eq!(agents.observation, None);
    // Only the catalog grant: agent rows are not this lane's.
    let mut lane = granted(crate::tmux_daemon::PushGrant {
        agents: false,
        ..BOTH
    });
    assert!(matches!(
        receive(&mut lane, text(AGENTS_CHANGED)),
        Err(CatalogEventError::Frame)
    ));
}
