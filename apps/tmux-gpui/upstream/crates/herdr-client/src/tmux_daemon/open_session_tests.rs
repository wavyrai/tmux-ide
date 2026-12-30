#![allow(clippy::unwrap_used)]
use super::*;
#[test]
fn opening_cannot_substitute_another_session_or_generation() {
    let scope = ServerScope {
        server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
        generation: "d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
    };
    let live = "live-session.0123456789abcdef0123";
    let value = serde_json::json!({"version":1,"server":{"serverId":scope.server_id,"generation":scope.generation},"workspaceName":"fixture","liveSessionId":live});
    assert_eq!(
        parse(&serde_json::to_vec(&value).unwrap(), &scope, live).unwrap(),
        "fixture"
    );
    for field in ["liveSessionId", "server", "workspaceName", "extra"] {
        let mut bad = value.clone();
        bad[field] = serde_json::json!("constructor");
        assert!(parse(&serde_json::to_vec(&bad).unwrap(), &scope, live).is_err());
    }
}
/// #1197: the answer from the example the daemon's own tests read too. A later
/// field is refused today (#1245).
#[test]
fn the_answer_of_a_later_daemon_is_read_as_the_example_says() {
    let sent = crate::from_the_future::message("actions", "session opened");
    let scope: ServerScope = serde_json::from_value(sent["server"].clone()).unwrap();
    let live = sent["liveSessionId"].as_str().unwrap();
    crate::from_the_future::check_reader(("actions", "session opened"), "rust", |answer| {
        let workspace = parse(answer.to_string().as_bytes(), &scope, live).ok()?;
        assert_eq!(answer["workspaceName"], workspace);
        Some(workspace)
    });
}
