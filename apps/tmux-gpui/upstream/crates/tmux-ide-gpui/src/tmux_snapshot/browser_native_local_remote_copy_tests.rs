//! The worker names the window's tmux session for remote copy: the name the
//! daemon puts on a copy, not the workspace name the stream was opened with.
#![allow(clippy::unwrap_used)]
use super::*;

fn fleet() -> fleet::Fleet {
    let fixture: serde_json::Value =
        serde_json::from_slice(include_bytes!("../../../../../fixtures/browser-fleet.json"))
            .unwrap();
    serde_json::from_value(fixture["fleet"].clone()).unwrap()
}

#[test]
fn a_remote_copy_is_scoped_to_the_tmux_session_of_the_open_route() {
    let mut fleet = fleet();
    let session = &mut fleet.groups[0].sessions[0];
    session.session_id = Some("live-session.a".into());
    session.name = "work".into();
    let state = State {
        fleet: Some(fleet),
        ..State::default()
    };
    assert_eq!(
        remote_copy_session(&state, "live-session.a").as_deref(),
        Some("work")
    );
    // A route the catalog does not list takes no copy.
    assert_eq!(remote_copy_session(&state, "live-session.other"), None);
    assert_eq!(
        remote_copy_session(&State::default(), "live-session.a"),
        None
    );
}
