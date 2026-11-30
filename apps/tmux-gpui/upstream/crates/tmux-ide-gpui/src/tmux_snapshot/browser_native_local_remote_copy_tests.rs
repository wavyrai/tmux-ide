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

fn route(live: &str) -> Route {
    Route {
        id: "route".into(),
        request: 1,
        target: Target {
            scope: ServerScope {
                server_id: format!("tmux-server.{}", "a".repeat(32)),
                generation: uuid::Uuid::new_v4().to_string(),
            },
            live: live.into(),
        },
        // A promoted session's workspace name is not its tmux name.
        workspace: "work-5442c426de1d225af07a8e3b2a541eeb".into(),
        window: None,
        notice: None,
        window_panes: Vec::new(),
    }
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
    let scope = remote_copy_scope("spark", Some(&route("live-session.a")), &state);
    assert_eq!(scope.machine, "spark");
    assert_eq!(scope.session.as_deref(), Some("work"));
    // A route the catalog does not list, no route, or no catalog: no copy.
    let other = remote_copy_scope("spark", Some(&route("live-session.other")), &state);
    assert_eq!(other.session, None);
    assert_eq!(remote_copy_scope("spark", None, &state).session, None);
    let empty = State::default();
    let unlisted = remote_copy_scope("spark", Some(&route("live-session.a")), &empty);
    assert_eq!(unlisted.session, None);
}
