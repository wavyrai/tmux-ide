#![allow(clippy::unwrap_used)]
//! #978: a ready frame says when the daemon resumed a pane from the base the
//! issue's cursor named.
use super::*;
use serde_json::json;

fn options() -> ConnectOptions {
    ConnectOptions {
        remote_peer: None,
        descriptor: serde_json::from_value(json!({"protocolVersion":2,"webSocketUrl":"ws://127.0.0.1:4000/v2/terminal/pane-streams/redeem","subprotocol":SUBPROTOCOL,"redemptionTicket":"unused","daemonInstanceId":"unused","requestId":"unused","expiresAt":1,"panes":["pane.one"],"effectiveViewerMode":"read-only"})).unwrap(),
        origin: "http://127.0.0.1:4000".into(),
        host_client_id: "native.test".into(),
        upgrade: Default::default(),
    }
}
fn ready(resumed: Option<serde_json::Value>) -> serde_json::Value {
    let mut frame =
        json!({"type":"terminal-delivery-ready","pane":"pane.one","negotiation":{"accepted":true}});
    if let Some(resumed) = resumed {
        frame["resumed"] = resumed;
    }
    frame
}
fn read(frame: serde_json::Value) -> Result<Event, Error> {
    parse(&frame.to_string(), &options(), true)
}

#[test]
fn a_resumed_ready_frame_carries_its_base_and_any_other_is_as_before() {
    let resumed = read(ready(Some(json!({"revision":7,"hash":"abc"})))).unwrap();
    assert!(matches!(
        &resumed,
        Event::ResumedReady { pane, revision: 7, hash, .. } if pane == "pane.one" && hash == "abc"
    ));
    assert_eq!(resumed.pane_bytes().unwrap().0, "pane.one");
    assert!(matches!(
        read(ready(None)).unwrap(),
        Event::DeliveryReady { pane, .. } if pane == "pane.one"
    ));
    for bad in [
        json!({"revision":7}),
        json!({"revision":-1,"hash":"abc"}),
        json!({"revision":7,"hash":"abc","extra":1}),
    ] {
        assert!(read(ready(Some(bad))).is_err());
    }
}
