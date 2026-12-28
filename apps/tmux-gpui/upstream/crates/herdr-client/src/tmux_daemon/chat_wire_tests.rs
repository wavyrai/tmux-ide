#![allow(clippy::unwrap_used)]
use super::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../..")
}
fn fixture(name: &str) -> Value {
    let path = repo()
        .join("packages/contracts/src/__tests__/fixtures")
        .join(name);
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}
fn parse(value: &Value) -> Result<ServerFrame, ChatWireError> {
    receive(&value.to_string())
}

fn capabilities(chat_lane: Option<Value>) -> Vec<u8> {
    let mut capabilities =
        json!({"remoteBridge":{"version":1,"path":"/api/v2/bridge","features":[]}});
    if let Some(offer) = chat_lane {
        capabilities["chatLane"] = offer;
    }
    json!({"status":"ok","daemon":{},"capabilities":capabilities})
        .to_string()
        .into_bytes()
}

#[test]
fn an_older_daemon_without_the_field_offers_no_lane() {
    assert!(!offers_lane(&capabilities(None)));
    assert!(!offers_lane(b"{}"));
    assert!(!offers_lane(b"not json"));
    assert!(!offers_lane(&capabilities(Some(Value::Null))));
}

#[test]
fn only_version_one_on_the_lane_path_with_both_features_counts() {
    let good = json!({"version":1,"path":"/api/v2/chat","features":["subscribe","commands"]});
    assert!(offers_lane(&capabilities(Some(good.clone()))));
    let more =
        json!({"version":1,"path":"/api/v2/chat","features":["images","commands","subscribe"]});
    assert!(offers_lane(&capabilities(Some(more))));
    for (key, value) in [
        ("version", json!(2)),
        ("version", json!(0)),
        ("path", json!("/api/v2/bridge")),
        ("features", json!(["subscribe"])),
        ("features", json!(["commands"])),
        ("features", json!([])),
    ] {
        let mut changed = good.clone();
        changed[key] = value;
        assert!(!offers_lane(&capabilities(Some(changed))), "{key}");
    }
    let mut failed: Value = serde_json::from_slice(&capabilities(Some(good))).unwrap();
    failed["status"] = json!("error");
    assert!(!offers_lane(failed.to_string().as_bytes()));
}

#[test]
fn ready_must_be_version_one_with_both_features() {
    let ready = |version: u64, features: Value| {
        parse(&json!({"type":"ready","version":version,"features":features}))
    };
    assert!(matches!(
        ready(1, json!(["subscribe", "commands"])),
        Ok(ServerFrame::Ready(_))
    ));
    assert_eq!(
        ready(2, json!(["subscribe", "commands"])),
        Err(ChatWireError::Version)
    );
    assert_eq!(ready(1, json!(["subscribe"])), Err(ChatWireError::Version));
    assert_eq!(
        parse(&json!({"type":"ready","version":1,"features":["subscribe","commands"],"x":1})),
        Err(ChatWireError::Malformed)
    );
}

#[test]
fn ids_are_of_the_contracts_form() {
    for good in ["chat_a", "chat_A-z_9", &format!("chat_{}", "x".repeat(64))] {
        assert!(ChatId::try_from(good.to_owned()).is_ok(), "{good}");
    }
    for bad in [
        "chat_",
        "chat_a b",
        "chat_é",
        "Chat_a",
        "a",
        &format!("chat_{}", "x".repeat(65)),
    ] {
        assert_eq!(
            ChatId::try_from(bad.to_owned()),
            Err(ChatWireError::Id),
            "{bad}"
        );
    }
    assert_eq!(numbered("i1", 'i'), Some(1));
    assert_eq!(
        numbered("i9999999999999999", 'i'),
        Some(9_999_999_999_999_999)
    );
    for bad in [
        "i0",
        "i01",
        "i",
        "i-1",
        "i+1",
        "p1",
        "i10000000000000000",
        "i1a",
    ] {
        assert_eq!(numbered(bad, 'i'), None, "{bad}");
    }
    assert_eq!(serde_json::to_value(ItemId(7)).unwrap(), json!("i7"));
    assert_eq!(serde_json::to_value(PermissionKey(3)).unwrap(), json!("p3"));
}

fn event(event: Value) -> Value {
    json!({"type":"event","chatId":"chat_a","event":event})
}
fn agent_text(fields: Value) -> Value {
    let mut item = json!({"id":"i1","revision":1,"seq":4,"turn":1,"type":"agent_text","text":"hi"});
    for (key, value) in fields.as_object().unwrap() {
        item[key] = value.clone();
    }
    event(json!({"seq":4,"type":"item.upsert","item":item}))
}

#[test]
fn frames_are_strict_and_items_ignore_unknown_fields() {
    assert!(parse(&agent_text(json!({}))).is_ok());
    // zod strips unknown keys inside items; a later daemon may add one.
    assert!(parse(&agent_text(json!({"future":true}))).is_ok());
    // Frames are .strict() in the contract.
    let mut extra = agent_text(json!({}));
    extra["future"] = json!(true);
    assert_eq!(parse(&extra), Err(ChatWireError::Malformed));
    for (key, value) in [
        ("revision", json!(0)),
        ("seq", json!(9_007_199_254_740_992_u64)),
        ("seq", json!(-1)),
        ("id", json!("i0")),
        ("type", json!("image")),
        ("text", Value::Null),
    ] {
        assert_eq!(
            parse(&agent_text(json!({ key: value }))),
            Err(ChatWireError::Malformed),
            "{key}"
        );
    }
    assert!(parse(&agent_text(json!({"seq": 9_007_199_254_740_991_u64}))).is_ok());
}

/// PR #500 round 2: a lane snapshot marks an item whose text it cut, with
/// how long the cut fields were.
#[test]
fn a_cut_item_says_so_and_only_as_true() {
    let truncated = |frame: Result<ServerFrame, ChatWireError>| match frame {
        Ok(ServerFrame::Event(EventFrame {
            event: LiveEvent::Logged(event),
            ..
        })) => match *event {
            LoggedEvent::Upsert { item, .. } => {
                Ok((item.head().truncated, item.head().original_length))
            }
            other => panic!("{other:?}"),
        },
        Ok(other) => panic!("{other:?}"),
        Err(error) => Err(error),
    };
    assert_eq!(truncated(parse(&agent_text(json!({})))), Ok((false, None)));
    assert_eq!(
        truncated(parse(&agent_text(json!({"truncated":true})))),
        Ok((true, None))
    );
    assert_eq!(
        truncated(parse(&agent_text(
            json!({"truncated":true,"originalLength":40_000})
        ))),
        Ok((true, Some(40_000)))
    );
    for bad in [json!(-1), json!(1.5), json!(9_007_199_254_740_992_u64)] {
        assert_eq!(
            truncated(parse(&agent_text(json!({ "originalLength": bad })))),
            Err(ChatWireError::Malformed)
        );
    }
    for bad in [json!(false), json!(1), json!("true")] {
        assert_eq!(
            truncated(parse(&agent_text(json!({ "truncated": bad })))),
            Err(ChatWireError::Malformed)
        );
    }
}

#[test]
fn nullable_fields_must_be_present() {
    let user = |change: &dyn Fn(&mut serde_json::Map<String, Value>)| {
        let mut item = json!({"id":"i1","revision":1,"seq":1,"turn":1,"type":"user","text":"hi",
            "clientMsgId":null,"by":"lane:a"});
        change(item.as_object_mut().unwrap());
        parse(&event(json!({"seq":1,"type":"item.upsert","item":item})))
    };
    assert!(user(&|_| {}).is_ok());
    assert_eq!(
        user(&|item| {
            item.remove("clientMsgId");
        }),
        Err(ChatWireError::Malformed)
    );
    let by = |text: String| {
        move |item: &mut serde_json::Map<String, Value>| {
            item.insert("by".into(), json!(text));
        }
    };
    assert_eq!(user(&by(String::new())), Err(ChatWireError::Malformed));
    assert!(user(&by("x".repeat(128))).is_ok());
    assert_eq!(user(&by("x".repeat(129))), Err(ChatWireError::Malformed));
}

#[test]
fn a_later_daemons_frame_type_is_ignored() {
    assert_eq!(
        parse(&json!({"type":"chat.typing","chatId":"chat_a"})),
        Ok(ServerFrame::Unknown)
    );
    assert_eq!(
        parse(&json!({"chatId":"chat_a"})),
        Err(ChatWireError::Malformed)
    );
    assert_eq!(receive("not json"), Err(ChatWireError::Malformed));
}

#[test]
fn a_snapshot_must_be_version_one_for_its_own_chat() {
    let recorded = fixture("chat-lane-recorded.json");
    let snapshot = recorded["fresh"][1].clone();
    assert_eq!(snapshot["type"], "snapshot");
    assert!(matches!(parse(&snapshot), Ok(ServerFrame::Snapshot(_))));
    let mut other = snapshot.clone();
    other["chatId"] = json!("chat_other");
    assert_eq!(parse(&other), Err(ChatWireError::Malformed));
    let mut later = snapshot;
    later["snapshot"]["version"] = json!(2);
    assert_eq!(parse(&later), Err(ChatWireError::Malformed));
}

fn chat() -> ChatId {
    ChatId::try_from("chat_a".to_owned()).unwrap()
}

#[test]
fn client_frames_have_the_contracts_shape() {
    let chat = chat();
    let encode = |frame: ClientFrame<'_>| -> Value {
        serde_json::from_str(&frame.encode().unwrap()).unwrap()
    };
    assert_eq!(
        encode(ClientFrame::Hello { version: VERSION }),
        json!({"type":"hello","version":1})
    );
    assert_eq!(
        encode(ClientFrame::Subscribe {
            chat_id: &chat,
            after_seq: None
        }),
        json!({"type":"subscribe","chatId":"chat_a","afterSeq":null})
    );
    assert_eq!(
        encode(ClientFrame::Subscribe {
            chat_id: &chat,
            after_seq: Some(17)
        }),
        json!({"type":"subscribe","chatId":"chat_a","afterSeq":17})
    );
    let answer = ChatCommand::Answer {
        key: PermissionKey(2),
        option_id: "allow".into(),
    };
    assert_eq!(
        encode(ClientFrame::Command {
            request_id: RequestId(12),
            chat_id: &chat,
            command: &answer
        }),
        json!({"type":"command","requestId":"r12","chatId":"chat_a",
            "command":{"type":"answer","key":"p2","optionId":"allow"}})
    );
}

#[test]
fn a_prompt_has_a_fresh_client_message_id() {
    let (
        ChatCommand::Prompt {
            client_msg_id: a, ..
        },
        ChatCommand::Prompt {
            client_msg_id: b, ..
        },
    ) = (ChatCommand::prompt("hi"), ChatCommand::prompt("hi"))
    else {
        unreachable!()
    };
    assert_ne!(a, b);
    assert!(ChatCommand::prompt("hi").check().is_ok());
}

/// The bounds the daemon enforces, as literals: 100,000 UTF-16 units of
/// prompt, 256 of option id, and 256 KiB of frame.
#[test]
fn commands_outside_the_daemons_bounds_never_leave_the_app() {
    let prompt = |text: String| ChatCommand::Prompt {
        client_msg_id: "m1".into(),
        text,
    };
    assert!(prompt("x".repeat(100_000)).check().is_ok());
    assert_eq!(
        prompt("x".repeat(100_001)).check(),
        Err(ChatWireError::Command)
    );
    // An emoji is two UTF-16 units, as zod counts.
    assert!(prompt("😀".repeat(50_000)).check().is_ok());
    assert_eq!(
        prompt(format!("{}x", "😀".repeat(50_000))).check(),
        Err(ChatWireError::Command)
    );
    assert_eq!(prompt(String::new()).check(), Err(ChatWireError::Command));
    let bad_id = ChatCommand::Prompt {
        client_msg_id: "m 1".into(),
        text: "hi".into(),
    };
    assert_eq!(bad_id.check(), Err(ChatWireError::Command));
    let answer = |option: String| ChatCommand::Answer {
        key: PermissionKey(1),
        option_id: option,
    };
    assert!(answer("o".repeat(256)).check().is_ok());
    assert_eq!(answer("o".repeat(257)).check(), Err(ChatWireError::Command));
    assert_eq!(answer(String::new()).check(), Err(ChatWireError::Command));
    // 100,000 control characters are a valid prompt, but escape to 600 KB of
    // JSON: the daemon would close the lane (1009), so the app refuses it.
    let escaped = prompt("\u{1}".repeat(100_000));
    assert!(escaped.check().is_ok());
    let chat = chat();
    let frame = ClientFrame::Command {
        request_id: RequestId(1),
        chat_id: &chat,
        command: &escaped,
    };
    assert_eq!(frame.encode(), Err(ChatWireError::TooLarge));
    let fits = prompt("x".repeat(100_000));
    assert!(
        ClientFrame::Command {
            request_id: RequestId(1),
            chat_id: &chat,
            command: &fits,
        }
        .encode()
        .is_ok()
    );
    assert_eq!(MAX_CLIENT_FRAME_BYTES, 262_144);
}

/// Builds the app's frame for a client frame the contract fixtures hold.
fn client_frame(value: &Value, encode: impl FnOnce(&ClientFrame<'_>) -> Value) -> Value {
    let chat = value
        .get("chatId")
        .map(|id| ChatId::try_from(id.as_str().unwrap().to_owned()).unwrap());
    let text = |key: &str| value["command"][key].as_str().unwrap().to_owned();
    let command = value
        .get("command")
        .map(|command| match command["type"].as_str().unwrap() {
            "prompt" => ChatCommand::Prompt {
                client_msg_id: text("clientMsgId"),
                text: text("text"),
            },
            "cancel" => ChatCommand::Cancel,
            "answer" => ChatCommand::Answer {
                key: PermissionKey(numbered(&text("key"), 'p').unwrap()),
                option_id: text("optionId"),
            },
            "setMode" => ChatCommand::SetMode {
                mode_id: text("modeId"),
            },
            "forceStop" => ChatCommand::ForceStop,
            "close" => ChatCommand::Close,
            "resume" => ChatCommand::Resume,
            other => panic!("the app has no command {other}"),
        });
    let frame = match value["type"].as_str().unwrap() {
        "hello" => ClientFrame::Hello {
            version: value["version"].as_u64().unwrap(),
        },
        "subscribe" => ClientFrame::Subscribe {
            chat_id: chat.as_ref().unwrap(),
            after_seq: value["afterSeq"].as_u64(),
        },
        "unsubscribe" => ClientFrame::Unsubscribe {
            chat_id: chat.as_ref().unwrap(),
        },
        "command" => {
            let request = value["requestId"].as_str().unwrap();
            ClientFrame::Command {
                request_id: RequestId(request.strip_prefix('r').unwrap().parse().unwrap()),
                chat_id: chat.as_ref().unwrap(),
                command: command.as_ref().unwrap(),
            }
        }
        other => panic!("the app has no client frame {other}"),
    };
    if let Some(command) = &command {
        assert!(command.check().is_ok(), "{value}");
    }
    encode(&frame)
}

/// The app's types against the contract (#894). `chat-lane-fixtures.test.ts`
/// proves that these two files parse with the zod schemas and hold every
/// variant of every union and enum in `chat.ts`; here every one of their
/// frames must parse into a known Rust frame, and every client frame must be
/// what the app itself would send. A variant added to the contract fails
/// there until a fixture has it, and then here until the app knows it.
#[test]
fn the_app_reads_and_writes_every_frame_of_the_contract_fixtures() {
    let recorded = fixture("chat-lane-recorded.json");
    let variants = fixture("chat-lane-variants.json");
    let server: Vec<&Value> = recorded["follow"]
        .as_array()
        .unwrap()
        .iter()
        .chain(recorded["resume"]["frames"].as_array().unwrap())
        .chain(recorded["fresh"].as_array().unwrap())
        .chain(variants["server"].as_array().unwrap())
        .collect();
    assert!(server.len() > 60, "{}", server.len());
    let mut cut = 0;
    for frame in server {
        match parse(frame) {
            Ok(ServerFrame::Unknown) | Err(_) => panic!("the app can't read {frame}"),
            Ok(ServerFrame::Snapshot(frame)) => {
                cut += frame
                    .snapshot
                    .items
                    .iter()
                    .filter(|i| i.head().truncated && i.head().original_length == Some(40_000))
                    .count();
            }
            Ok(_) => {}
        }
    }
    assert_eq!(cut, 1, "the variants file holds one cut item");
    let client: Vec<&Value> = recorded["client"]
        .as_array()
        .unwrap()
        .iter()
        .chain(variants["client"].as_array().unwrap())
        .collect();
    assert!(client.len() > 15, "{}", client.len());
    for frame in client {
        let sent = client_frame(frame, |built| {
            serde_json::from_str(&built.encode().unwrap()).unwrap()
        });
        assert_eq!(&sent, frame);
    }
}

/// The contract's constants, as literals in `chat.ts` and the lane.
#[test]
fn the_wire_constants_are_the_contracts() {
    let contract = std::fs::read_to_string(repo().join("packages/contracts/src/chat.ts")).unwrap();
    for line in [
        "export const CHAT_CONTRACT_VERSION = 1;",
        "export const CHAT_LANE_PATH = \"/api/v2/chat\";",
        "export const CHAT_LANE_SUBPROTOCOL = \"tmux-ide-chat-v1\";",
        "export const CHAT_LANE_FEATURES = [\"subscribe\", \"commands\"] as const;",
        "export const CHAT_LANE_MAX_CLIENT_FRAME_BYTES = 256 * 1024;",
        "export const CHAT_PROMPT_MAX_CHARS = 100_000;",
        // The item head's optional fields, which zod would strip if renamed.
        "  truncated: z.literal(true).optional(),",
        "  originalLength: countSchema.optional(),",
    ] {
        assert!(
            contract.lines().any(|l| l == line),
            "chat.ts changed: {line}"
        );
    }
    let lane =
        std::fs::read_to_string(repo().join("packages/daemon/src/server/chat-lane-upgrade.ts"))
            .unwrap();
    assert!(
        lane.lines()
            .any(|l| l == "const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;"),
        "the lane's buffer cap changed: change MAX_MESSAGE_BYTES with it"
    );
    let capability =
        std::fs::read_to_string(repo().join("packages/daemon/src/command-center/server.ts"))
            .unwrap();
    assert!(capability.contains("c.req.query(\"chatLane\") === \"1\""));
    assert_eq!(VERSION, 1);
    assert_eq!(PATH, "/api/v2/chat");
    assert_eq!(SUBPROTOCOL, "tmux-ide-chat-v1");
    assert_eq!(CAPABILITY_PATH, "api/v2/capabilities?chatLane=1");
    assert_eq!(FEATURES, ["subscribe", "commands"]);
    assert_eq!(MAX_CLIENT_FRAME_BYTES, 256 * 1024);
    assert_eq!(MAX_PROMPT_UTF16, 100_000);
    assert_eq!(MAX_MESSAGE_BYTES, 16 * 1024 * 1024);
}

#[test]
fn a_history_that_is_not_saved_says_why() {
    let frame = |problem: Value| {
        parse(&json!({"type":"history.saving","chatId":"chat_a","problem":problem})).unwrap()
    };
    let problem = |frame: ServerFrame| match frame {
        ServerFrame::Saving(frame) => frame.problem,
        other => panic!("{other:?}"),
    };
    assert_eq!(problem(frame(Value::Null)), None);
    for (word, reason) in [
        ("disk_full", SavingReason::DiskFull),
        ("not_allowed", SavingReason::NotAllowed),
        ("folder_gone", SavingReason::FolderGone),
        ("other", SavingReason::Other),
        // A later daemon's reason must not end the lane.
        ("on_fire", SavingReason::Other),
    ] {
        let folder = Some("/chats/chat_a".to_owned());
        assert_eq!(
            problem(frame(json!({"reason":word,"folder":folder}))),
            Some(SavingProblem { reason, folder })
        );
    }
    assert_eq!(
        problem(frame(json!({"reason":"disk_full","folder":null}))),
        Some(SavingProblem {
            reason: SavingReason::DiskFull,
            folder: None
        })
    );
}
