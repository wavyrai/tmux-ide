//! #1190: what a later daemon adds to its layouts, pane faults and message
//! types never ends the stream. What stays exact: who the stream belongs to,
//! terminal contents, and the types of today this app never asks for.
use serde_json::{Value, json};

use super::super::wire::{self, Live};
use super::super::*;
use super::transport::options;
use crate::from_the_future::{LATER, with_extra_fields, with_today};
use crate::tmux_topology::Topology as Layouts;

fn stream() -> (ConnectOptions, Live) {
    let mut options = options(12345);
    options.descriptor.panes = vec!["pane.a".into()];
    let live = Live::new(&options);
    (options, live)
}
fn read(frame: &Value) -> Result<Event, Error> {
    let (options, mut live) = stream();
    wire::parse_live(&frame.to_string(), &options, &mut live, true)
}
fn window(event: Event) -> crate::tmux_topology::Layout {
    let Event::Control(raw) = event else {
        panic!("{event:?}")
    };
    let generation = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";
    let mut layouts = Layouts::new(generation.into(), vec!["pane.a".into()]).unwrap();
    layouts.apply_control(&raw).unwrap();
    layouts.layouts()["window.one"].clone()
}

#[test]
fn values_of_a_later_daemon_read_as_none_or_unknown() {
    for (adds, frame, today) in with_today("pane-stream") {
        let event = read(&frame).unwrap_or_else(|e| panic!("{adds}: {e}"));
        match adds.as_str() {
            "frame type" => assert!(matches!(event, Event::Later)),
            "pane fault reason" | "pane hold reason" => {
                let Event::PaneFault(fault) = event else {
                    panic!("{adds}")
                };
                assert_eq!(fault.retry_in_ms, 4000);
                let expected = match adds.as_str() {
                    "pane fault reason" => (PaneFaultReason::Unknown, None),
                    _ => (PaneFaultReason::Held, Some(PaneHoldWhy::Unknown)),
                };
                assert_eq!((fault.reason, fault.why), expected);
            }
            // The rest of the layout reads as it does with today's value.
            _ => {
                let mut expected = window(read(&today).unwrap());
                let pane = &mut expected.panes[0];
                match adds.as_str() {
                    "border status" => {
                        expected.pane_border_status = crate::tmux_topology::BorderStatus::Off;
                    }
                    "copy mode keys" => assert!(expected.mode_keys.take().is_some()),
                    "name source" => assert!(pane.display_name_source.take().is_some()),
                    "browser kind" => assert!(pane.browser_kind.take().is_some()),
                    "chat harness" => assert!(pane.chat.take().is_some()),
                    other => panic!("say here how the app reads a later {other}"),
                }
                assert_eq!(window(event), expected, "{adds}");
            }
        }
    }
    // A later reason may come with a hold's why, or a why of its own.
    let fault =
        json!({"type":"pane-fault","pane":"pane.a","reason":LATER,"why":LATER,"retryInMs":0});
    assert!(matches!(read(&fault), Ok(Event::PaneFault(_))));
}

#[test]
fn layouts_faults_and_topology_read_the_same_with_fields_of_a_later_daemon() {
    for (adds, _, today) in with_today("pane-stream") {
        let extra = with_extra_fields(&today);
        match read(&today) {
            // A type of today that this app never asks for.
            Err(Error::Frame) => assert_eq!(adds, "frame type"),
            Ok(Event::PaneFault(fault)) => {
                assert!(matches!(read(&extra), Ok(Event::PaneFault(same)) if same == fault));
            }
            Ok(event) => assert_eq!(window(read(&extra).unwrap()), window(event), "{adds}"),
            Err(error) => panic!("{adds}: {error}"),
        }
    }
    let (options, mut live) = stream();
    let ready = json!({"type":"ready","protocolVersion":2,
        "requestId":options.descriptor.request_id,
        "daemonInstanceId":options.descriptor.daemon_instance_id,
        "connectionClientId":"native.test","panes":["pane.a"],
        "effectiveViewerMode":"interactive","inputLifetime":true,"topologyInPlace":true});
    let ready = with_extra_fields(&ready).to_string();
    assert!(matches!(
        wire::parse_live(&ready, &options, &mut live, false),
        Ok(Event::Ready(_))
    ));
    let topology = json!({"type":"topology","topologyEpoch":1,"panes":["pane.a","pane.b"],
        "removed":[],"added":["pane.b"]});
    let topology = with_extra_fields(&topology).to_string();
    assert!(matches!(
        wire::parse_live(&topology, &options, &mut live, true),
        Ok(Event::Topology { change, .. }) if change.added == ["pane.b"]
    ));
}

/// Rights are never guessed, and terminal contents stay exact.
#[test]
fn rights_and_terminal_contents_stay_exact() {
    let (options, mut live) = stream();
    let ready = |mode: &str| {
        json!({"type":"ready","protocolVersion":2,
            "requestId":options.descriptor.request_id,
            "daemonInstanceId":options.descriptor.daemon_instance_id,
            "connectionClientId":"native.test","panes":["pane.a"],
            "effectiveViewerMode":mode,"inputLifetime":true})
        .to_string()
    };
    assert!(wire::parse_live(&ready("interactive"), &options, &mut live, false).is_ok());
    assert!(wire::parse_live(&ready(LATER), &options, &mut live, false).is_err());
    let transaction = "b987f903-e864-43dd-8591-8d0a464ca6e8";
    for contents in [
        json!({"type":"terminal-delivery-envelope","pane":"pane.a","envelope":{}}),
        json!({"type":"terminal-projection-envelope","pane":"pane.a","envelope":{}}),
        json!({"type":"terminal-delivery-ready","pane":"pane.a","negotiation":{}}),
        json!({"type":"terminal-delivery-chunk","pane":"pane.a","transactionId":transaction,
            "index":0,"data":""}),
    ] {
        assert!(read(&contents).is_ok(), "{contents}");
        let mut extra = contents;
        extra[LATER] = json!(1);
        assert!(read(&extra).is_err(), "{extra}");
    }
    let chunk = |header: &Value| {
        let header = header.to_string().into_bytes();
        let mut bytes = b"TDC1".to_vec();
        bytes.extend(u32::try_from(header.len()).unwrap().to_be_bytes());
        bytes.extend(header);
        let (_, live) = stream();
        wire::parse_binary_live(&bytes, &live)
    };
    let mut header = json!({"pane":"pane.a","transactionId":transaction,"index":0});
    assert!(chunk(&header).is_ok());
    header[LATER] = json!(1);
    assert!(chunk(&header).is_err());
}

/// The ticket says which panes, with which rights: all of it must be known.
#[test]
fn a_ticket_with_a_field_of_a_later_daemon_is_refused() {
    let mut ticket = json!({"protocolVersion":2,
        "webSocketUrl":"ws://127.0.0.1:4111/v2/terminal/pane-streams/redeem",
        "subprotocol":SUBPROTOCOL,"redemptionTicket":format!("ps2_{}", "a".repeat(43)),
        "daemonInstanceId":"e01ce8ee-74d8-40d0-9a59-a096050a6ade",
        "requestId":"b987f903-e864-43dd-8591-8d0a464ca6e8","expiresAt":9_999_999_999_999_u64,
        "panes":["pane.a"],"effectiveViewerMode":"interactive"});
    let read = |ticket: &Value| serde_json::from_value::<IssuedDescriptor>(ticket.clone());
    assert!(read(&ticket).unwrap().validate().is_ok());
    ticket[LATER] = json!(1);
    assert!(read(&ticket).is_err());
}
