#![allow(clippy::unwrap_used)]
use super::*;
#[test]
fn receipt_requires_exact_operation_and_generation() {
    let id = Uuid::new_v4();
    let generation = Uuid::new_v4().to_string();
    let mut receipt = serde_json::json!({"operationId":id.to_string(),"daemonInstanceId":generation,"outcome":"created","fleetSessionId":"session.0123456789abcdef","workspaceName":"canonical","displayName":"visible","liveSessionId":"live-session.0123456789abcdef0123"});
    let bytes = serde_json::to_vec(&receipt).unwrap();
    assert!(parse(&bytes, id, &generation).is_ok());
    assert!(matches!(
        parse(&bytes, Uuid::new_v4(), &generation),
        Err(Error::ServerChanged)
    ));
    assert!(matches!(
        parse(&bytes, id, "replacement"),
        Err(Error::ServerChanged)
    ));
    receipt["liveSessionId"] = "canonical".into();
    assert!(parse(&serde_json::to_vec(&receipt).unwrap(), id, &generation).is_err());
}
#[test]
fn creation_names_cannot_be_options_or_control_sequences() {
    for value in ["", "-L", "bad\nname", "bad\u{7f}", "bad\u{85}"] {
        assert!(!valid_display(value));
    }
    assert!(valid_display("My shell 🚀"));
    assert!(!valid_display(&"x".repeat(101)));
}
/// #1197: the answer from the example the daemon's own tests read too. A later
/// field or outcome is refused today, although the session exists (#1245).
#[test]
fn the_answer_of_a_later_daemon_is_read_as_the_example_says() {
    let read = |answer: &serde_json::Value, bytes: Result<CreatedSession, Error>| {
        let made = bytes.ok()?;
        let live = answer.get("liveSessionId").and_then(|id| id.as_str());
        assert_eq!(live, made.live_session_id.as_deref());
        assert_eq!(answer["fleetSessionId"], made.fleet_session_id);
        assert_eq!(answer["workspaceName"], made.workspace_name);
        assert_eq!(answer["displayName"], made.display_name);
        Some(made)
    };
    let sent = crate::from_the_future::message("actions", "session created");
    let id = Uuid::parse_str(sent["operationId"].as_str().unwrap()).unwrap();
    let generation = sent["daemonInstanceId"].as_str().unwrap();
    let scoped = ("actions", "session created");
    crate::from_the_future::check_reader(scoped, "rust", |answer| {
        read(answer, parse(answer.to_string().as_bytes(), id, generation))
    });
    let first = ("actions", "session created by a daemon without a server");
    crate::from_the_future::check_reader(first, "rust", |answer| {
        let bytes = answer.to_string();
        let made = super::super::local_session::parse(bytes.as_bytes(), id, generation);
        read(&answer["result"], made)
    });
    for answer in crate::from_the_future::with_values(scoped, "/outcome") {
        let made = parse(answer.to_string().as_bytes(), id, generation).unwrap();
        let outcome = format!("{:?}", made.outcome).to_lowercase();
        assert_eq!(answer["outcome"], outcome);
    }
}
