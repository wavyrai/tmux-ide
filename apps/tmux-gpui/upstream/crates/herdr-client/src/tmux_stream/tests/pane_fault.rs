use super::super::*;
fn options() -> ConnectOptions {
    ConnectOptions {
        remote_peer: None,
        descriptor: serde_json::from_value(serde_json::json!({"protocolVersion":2,"webSocketUrl":"ws://127.0.0.1:4000/v2/terminal/pane-streams/redeem","subprotocol":SUBPROTOCOL,"redemptionTicket":"unused","daemonInstanceId":"unused","requestId":"unused","expiresAt":1,"panes":["pane.one"],"effectiveViewerMode":"read-only"})).unwrap(),
        origin:"http://127.0.0.1:4000".into(),host_client_id:"native.test".into(),upgrade:Default::default(),
    }
}
/// Capability 126: one pane's fault is that pane's event, not a stream failure.
#[test]
fn a_pane_fault_names_a_known_pane_its_reason_and_retry_time() {
    let parse = |value: serde_json::Value| wire::parse(&value.to_string(), &options(), true);
    let fault = serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"held","why":"too-large","retryInMs":12000});
    let Ok(Event::PaneFault(parsed)) = parse(fault.clone()) else {
        panic!("a pane fault is its own event");
    };
    assert_eq!(
        parsed,
        PaneFault {
            pane: "pane.one".into(),
            reason: PaneFaultReason::Held,
            why: Some(PaneHoldWhy::TooLarge),
            retry_in_ms: 12_000,
        }
    );
    for reason in ["open-failed", "backlog", "sink-failed"] {
        let frame = serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":reason,"retryInMs":0});
        assert!(matches!(parse(frame), Ok(Event::PaneFault(_))));
    }
    assert!(matches!(
        parse(
            serde_json::json!({"type":"pane-fault","pane":"pane.unissued","reason":"backlog","retryInMs":0})
        ),
        Err(Error::Identity)
    ));
    for bad in [
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"other","retryInMs":0}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"backlog","retryInMs":-1}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"backlog","retryInMs":600001}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"backlog"}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"backlog","retryInMs":0,"extra":1}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"backlog","why":"failed","retryInMs":0}),
        serde_json::json!({"type":"pane-fault","pane":"pane.one","reason":"held","retryInMs":0}),
    ] {
        assert!(parse(bad).is_err());
    }
    let pane_bytes = parse(fault).unwrap();
    assert!(pane_bytes.pane_bytes().is_none());
}
