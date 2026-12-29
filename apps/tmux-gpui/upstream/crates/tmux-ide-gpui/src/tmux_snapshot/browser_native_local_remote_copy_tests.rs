//! The worker names the window's tmux session for remote copy: the name the
//! daemon puts on a copy, not the workspace name the stream was opened with.
#![allow(clippy::unwrap_used)]
use super::*;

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
    // The window shows "work"; the daemon marks the copy with tmux's name.
    let coded = "work-5442c426de1d225af07a";
    let names = BTreeMap::from([("live-session.a".to_owned(), coded.to_owned())]);
    let scope = remote_copy_scope("spark", Some(&route("live-session.a")), &names);
    assert_eq!(scope.machine, "spark");
    assert_eq!(scope.session.as_deref(), Some(coded));
    // A route the catalog does not list, no route, or no catalog: no copy.
    let other = remote_copy_scope("spark", Some(&route("live-session.other")), &names);
    assert_eq!(other.session, None);
    assert_eq!(remote_copy_scope("spark", None, &names).session, None);
    let unlisted = remote_copy_scope("spark", Some(&route("live-session.a")), &BTreeMap::new());
    assert_eq!(unlisted.session, None);
}
