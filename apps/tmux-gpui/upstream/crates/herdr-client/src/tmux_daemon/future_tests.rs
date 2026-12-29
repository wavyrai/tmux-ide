//! What a later daemon adds must not end a connection (#1190). The examples
//! in `packages/contracts/fixtures/from-the-future` are the contract tests'
//! too, which keep them complete: a new set of values there needs an example,
//! and then an answer here.
#![allow(clippy::unwrap_used)]
use super::chat_store::*;
use super::chat_wire::*;
use crate::from_the_future::{LATER, contracts, examples, with_extra_fields};
use serde_json::{Value, json};

#[test]
fn chat_frames_of_today_read_the_same_with_fields_of_a_later_daemon() {
    let recorded = contracts("src/__tests__/fixtures/chat-lane-recorded.json");
    let variants = contracts("src/__tests__/fixtures/chat-lane-variants.json");
    let mut read = 0;
    for frames in [
        &recorded["follow"],
        &recorded["resume"]["frames"],
        &recorded["fresh"],
        &variants["server"],
    ] {
        for frame in frames.as_array().unwrap() {
            let today = receive(&frame.to_string()).unwrap();
            let later = receive(&with_extra_fields(frame).to_string());
            assert_eq!(later.as_ref(), Ok(&today), "{frame}");
            // A value of today that this app forgot would read as a later one.
            let shown = format!("{today:?}");
            let mut words = shown.split(|c: char| !c.is_alphanumeric());
            let says_so = frame.to_string().contains(r#""unknown""#);
            assert!(says_so || words.all(|word| word != "Unknown"), "{frame}");
            read += 1;
        }
    }
    assert!(read > 60, "{read}");
}

/// The status or item of an example's event.
fn event(frame: ServerFrame) -> LoggedEvent {
    match frame {
        ServerFrame::Event(EventFrame {
            event: LiveEvent::Logged(event),
            ..
        }) => *event,
        other => panic!("{other:?}"),
    }
}
fn item(frame: ServerFrame) -> ChatItem {
    match event(frame) {
        LoggedEvent::Upsert { item, .. } => item,
        other => panic!("{other:?}"),
    }
}
fn status(frame: ServerFrame) -> ChatStatus {
    match event(frame) {
        LoggedEvent::State { status, .. } => status,
        other => panic!("{other:?}"),
    }
}

#[test]
fn every_chat_value_of_a_later_daemon_reads_as_one_the_app_can_show() {
    let mut live_only = 0;
    for (adds, example) in examples("chat") {
        let frame = receive(&example.to_string()).unwrap_or_else(|e| panic!("{adds}: {e}"));
        match adds.as_str() {
            "server frame type" => assert_eq!(frame, ServerFrame::Unknown),
            "event type" if example["event"]["seq"].is_null() => {
                live_only += 1;
                assert!(matches!(
                    frame,
                    ServerFrame::Event(EventFrame {
                        event: LiveEvent::Later { .. },
                        ..
                    })
                ));
            }
            "event type" => assert!(matches!(event(frame), LoggedEvent::Later { seq: 4, .. })),
            "item type" => {
                let item = item(frame);
                assert_eq!(item.id(), ItemId(1));
                assert!(matches!(item, ChatItem::Later(_)));
            }
            "tool kind" | "tool status" => {
                let ChatItem::Tool(tool) = item(frame) else {
                    panic!("{adds}")
                };
                let expected = match adds.as_str() {
                    "tool kind" => (ToolKind::Other, ToolStatus::Completed),
                    _ => (ToolKind::Read, ToolStatus::Unknown),
                };
                assert_eq!((tool.kind, tool.status), expected);
            }
            "permission state" | "permission option kind" => {
                let ChatItem::Permission(asked) = item(frame) else {
                    panic!("{adds}")
                };
                if adds == "permission state" {
                    assert_eq!(asked.state, PermissionState::Unknown);
                } else {
                    assert_eq!(asked.options[1].kind, PermissionOptionKind::Unknown);
                }
            }
            "phase" => assert_eq!(status(frame).phase, ChatPhase::Unknown),
            "harness" => assert_eq!(status(frame).harness, ChatHarness::Unknown),
            "title source" => assert_eq!(status(frame).title.source, TitleSource::Unknown),
            "login kind" => assert_eq!(status(frame).login.unwrap().label(), "A new login"),
            "stop reason" => {
                assert_eq!(status(frame).last_stop_reason, Some(StopReason::Unknown));
            }
            "refusal reason" => assert!(matches!(
                frame,
                ServerFrame::Refused(RefusedFrame {
                    reason: CommandRefusal::Unknown,
                    ..
                })
            )),
            "saving reason" => assert!(matches!(
                frame,
                ServerFrame::Saving(SavingFrame {
                    problem: Some(SavingProblem::Other),
                    ..
                })
            )),
            "subscribe.refused reason" => assert!(matches!(
                frame,
                ServerFrame::SubscribeRefused(SubscribeRefusedFrame {
                    reason: SubscribeRefusal::Unknown,
                    ..
                })
            )),
            other => panic!("say here how the app reads a later {other}"),
        }
    }
    assert_eq!(live_only, 1);
}

/// What the app knows stays checked: a message of today with a field missing
/// or wrong is not taken for a later one.
#[test]
fn a_known_type_with_wrong_fields_is_not_taken_for_a_later_one() {
    let event = |event: Value| {
        receive(&json!({"type":"event","chatId":"chat_a","event":event}).to_string())
    };
    let item = |kind: &str| {
        event(json!({"seq":1,"type":"item.upsert",
        "item":{"id":"i1","revision":1,"seq":1,"turn":1,"type":kind}}))
    };
    for known in [
        "user",
        "agent_text",
        "thought",
        "tool",
        "permission",
        "plan",
        "notice",
        "error",
    ] {
        assert_eq!(item(known), Err(ChatWireError::Malformed), "{known}");
    }
    assert!(item(LATER).is_ok());
    for known in ["item.upsert", "item.append", "chat.state", "viewer.count"] {
        let bare = event(json!({"seq":1,"type":known}));
        assert_eq!(bare, Err(ChatWireError::Malformed), "{known}");
    }
    let login = |kind: &str| {
        serde_json::from_value::<LoginReport>(json!({"kind":kind,"label":"x"})).is_ok()
    };
    assert!(login("api_key") && login("signed_out") && login(LATER));
    for known in ["subscription", "cloud_provider", "unknown"] {
        assert!(!login(known), "{known}");
    }
}

/// A later daemon's events count like any other, so the chat stays live
/// instead of asking for the whole chat again after each.
#[test]
fn a_chat_stays_live_through_items_and_events_it_does_not_know() {
    let chat = ChatId::try_from("chat_a".to_owned()).unwrap();
    let mut store = ChatStore::new(chat);
    let status = json!({"phase":"idle","harness":"claude-code","title":{"text":"x","source":"agent"},
        "login":null,"lastStopReason":null,"mode":null,"usage":null});
    let snapshot =
        json!({"version":1,"chatId":"chat_a","seq":3,"status":status,"items":[],"omittedItems":0});
    store.apply_snapshot(serde_json::from_value(snapshot).unwrap());
    for event in [
        json!({"seq":4,"type":"item.upsert","item":{"id":"i1","revision":1,"seq":4,"turn":1,"type":LATER}}),
        json!({"seq":5,"type":"item.append","id":"i1","revision":2,"text":"more"}),
        json!({"seq":6,"type":LATER}),
        json!({"type":LATER}),
        json!({"seq":7,"type":"item.upsert","item":{"id":"i2","revision":1,"seq":7,"turn":1,"type":"agent_text","text":"hi"}}),
    ] {
        let live = serde_json::from_value(event.clone()).unwrap();
        assert_eq!(store.apply_live(live), Ok(()), "{event}");
        assert_eq!(store.link(), ChatLink::Live);
    }
    assert_eq!(store.seq(), Some(7));
    assert_eq!(store.items().len(), 2);
    assert_eq!(store.items()[0].head().revision, 2);
}
