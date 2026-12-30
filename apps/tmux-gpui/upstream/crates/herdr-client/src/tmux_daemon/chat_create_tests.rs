//! New chat over a fake daemon: one POST with the operation id, the exact
//! body, the owner's bearer, and each answer read as the daemon meant it.
#![allow(clippy::unwrap_used)]
use super::*;
use std::{
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::OpenOptionsExt,
    sync::Mutex,
    thread,
    time::Instant,
};

/// What the fake daemon answers the POST with.
enum Answer {
    Json(serde_json::Value),
    Status(u16),
    /// Read the request, then close without a word.
    Nothing,
}

/// One POST as the daemon saw it: its operation id header, its body, and
/// whether it carried the owner's bearer.
struct Seen {
    operation: Option<String>,
    body: serde_json::Value,
    bearer: bool,
}

fn exercise(
    version: &str,
    answer: Answer,
) -> (Uuid, Result<CreatedChat, ChatCreateError>, Vec<Seen>) {
    let sandbox = super::super::tests::Sandbox::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let path = sandbox.0.join("daemon.json");
    let record = serde_json::json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,"productVersion":version,"instanceId":Uuid::new_v4().to_string(),"startedAt":"2026-12-02T02:00:00Z","bindHostname":"127.0.0.1","authToken":"private-fixture-secret"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let mut identity = record.clone();
    identity["ok"] = true.into();
    identity.as_object_mut().unwrap().remove("authToken");
    let posts = Arc::new(Mutex::new(Vec::new()));
    let seen = posts.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let server = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(12);
        while !stopped.load(std::sync::atomic::Ordering::Acquire) && Instant::now() < deadline {
            let mut socket = match listener.accept() {
                Ok((socket, _)) => socket,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                Err(e) => panic!("{e}"),
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                let mut b = [0];
                socket.read_exact(&mut b).unwrap();
                headers.push(b[0]);
                assert!(headers.len() < 8192);
            }
            let headers = String::from_utf8(headers).unwrap();
            let lower = headers.to_lowercase();
            let (status, body) = if headers.starts_with("GET /identity") {
                (200, identity.to_string())
            } else {
                assert!(
                    headers.starts_with("POST /api/v2/action/workspace.chat.create "),
                    "{headers}"
                );
                let length = lower
                    .lines()
                    .find_map(|l| {
                        l.strip_prefix("content-length:")
                            .map(|n| n.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                let mut bytes = vec![0; length];
                socket.read_exact(&mut bytes).unwrap();
                seen.lock().unwrap().push(Seen {
                    operation: lower
                        .lines()
                        .find_map(|l| l.strip_prefix("x-tmux-ide-operation-id:"))
                        .map(|v| v.trim().to_owned()),
                    body: serde_json::from_slice(&bytes).unwrap(),
                    bearer: headers.contains("Bearer private-fixture-secret"),
                });
                match &answer {
                    Answer::Json(value) => (200, value.to_string()),
                    Answer::Status(status) => (*status, "{}".to_owned()),
                    Answer::Nothing => continue,
                }
            };
            write!(
                socket,
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        }
    });
    let operation = Uuid::new_v4();
    let source = CatalogSource::Local(path);
    let result = source.create_chat(
        operation,
        &ChatCreate {
            workspace_name: "fixture project".into(),
            pane: "pane.editor".into(),
            placement: ChatPlacement::Right,
        },
        &Arc::new(AtomicBool::new(false)),
    );
    stop.store(true, std::sync::atomic::Ordering::Release);
    server.join().unwrap();
    let seen = std::mem::take(&mut *posts.lock().unwrap());
    (operation, result, seen)
}

fn refusal(code: &str, message: &str) -> Answer {
    Answer::Json(serde_json::json!({"ok":false,"error":{"code":code,"message":message}}))
}

#[test]
fn a_chat_is_one_post_with_the_operation_id_and_its_receipt_reads() {
    let (operation, result, seen) = exercise(
        "2.9.30",
        Answer::Json(serde_json::json!({"ok":true,"result":{
            "chatId":"chat_abcdefABCD12","semanticPaneId":"pane-chat-1","pane":"%14","session":"$3","window":"@7"}})),
    );
    assert_eq!(seen.len(), 1, "one POST");
    assert_eq!(
        seen[0].operation.as_deref(),
        Some(operation.to_string().as_str()),
        "the operation id rides in its header"
    );
    assert!(seen[0].bearer, "with the owner's credential");
    assert_eq!(
        seen[0].body,
        serde_json::json!({"target":{"workspaceName":"fixture project","semanticPaneId":"pane.editor"},"harness":"claude-code","placement":"right"})
    );
    assert_eq!(
        result.unwrap(),
        CreatedChat {
            chat_id: ChatId::try_from("chat_abcdefABCD12".to_owned()).unwrap(),
            semantic_pane_id: "pane-chat-1".into(),
            pane: "%14".into(),
            session: "$3".into(),
            window: "@7".into(),
        }
    );
}

#[test]
fn each_refusal_carries_its_code_and_the_daemons_words() {
    for (code, want) in [
        ("harness_unavailable", RefusalCode::HarnessUnavailable),
        ("workspace_unavailable", RefusalCode::WorkspaceUnavailable),
        ("bad_request", RefusalCode::BadRequest),
        ("pane_creation_failed", RefusalCode::PaneCreationFailed),
        ("operation_conflict", RefusalCode::Other),
    ] {
        let (_, result, seen) = exercise("2.9.30", refusal(code, "Claude Code is not installed."));
        assert_eq!(seen.len(), 1, "{code}");
        match result {
            Err(ChatCreateError::Refused { code: got, message }) => {
                assert_eq!(got, want, "{code}");
                assert_eq!(message, "Claude Code is not installed.");
            }
            other => panic!("{code}: {other:?}"),
        }
    }
}

#[test]
fn a_lost_answer_is_uncertain_and_never_sent_again() {
    let (operation, result, seen) = exercise("2.9.30", Answer::Nothing);
    assert_eq!(seen.len(), 1, "no second POST");
    assert!(
        matches!(result, Err(ChatCreateError::Uncertain { operation_id, .. }) if operation_id == operation)
    );
}

#[test]
fn a_request_turned_down_before_it_ran_is_not_uncertain() {
    let (_, result, seen) = exercise("2.9.30", Answer::Status(400));
    assert_eq!(seen.len(), 1);
    assert!(matches!(result, Err(ChatCreateError::Status(400))));
}

#[test]
fn a_daemon_without_chats_is_never_asked() {
    let (_, result, seen) = exercise("2.9.29", refusal("bad_request", "unused"));
    assert!(seen.is_empty(), "no POST to a daemon without the chat lane");
    assert!(matches!(
        result,
        Err(ChatCreateError::Refused {
            code: RefusalCode::WorkspaceUnavailable,
            ..
        })
    ));
    assert!(serves_chat(Some("2.9.30")));
    assert!(!serves_chat(Some("2.9.29")));
    assert!(!serves_chat(None));
}

#[test]
fn the_target_names_a_tmux_pane_or_a_semantic_one_and_nothing_else() {
    let target = |pane: &str| {
        body(&ChatCreate {
            workspace_name: "fixture".into(),
            pane: pane.into(),
            placement: ChatPlacement::Right,
        })
        .map(|b| serde_json::from_slice::<serde_json::Value>(&b).unwrap()["target"].clone())
    };
    assert_eq!(target("%12").unwrap(), serde_json::json!({"pane":"%12"}));
    assert_eq!(
        target("pane-a.1").unwrap(),
        serde_json::json!({"workspaceName":"fixture","semanticPaneId":"pane-a.1"})
    );
    for workspace in ["", " fixture", "fix\nture"] {
        assert!(
            matches!(
                body(&ChatCreate {
                    workspace_name: workspace.into(),
                    pane: "pane-a.1".into(),
                    placement: ChatPlacement::Right,
                }),
                Err(ChatCreateError::Input)
            ),
            "{workspace:?}"
        );
    }
    for bad in ["", "%", "%1x", "%1234567890", "a b", "../x", "__proto__"] {
        assert!(
            matches!(target(bad), Err(ChatCreateError::Input)),
            "{bad:?}"
        );
    }
}

#[test]
fn a_receipt_that_does_not_read_is_uncertain() {
    let op = Uuid::new_v4();
    let good = serde_json::json!({"ok":true,"result":{
        "chatId":"chat_abcdefABCD12","semanticPaneId":"pane-chat-1","pane":"%1","session":"$1","window":"@1"}});
    assert!(parse(&serde_json::to_vec(&good).unwrap(), op).is_ok());
    let mut cases = Vec::new();
    for (field, value) in [
        ("chatId", "abc"),
        ("semanticPaneId", "%1"),
        ("pane", "pane.x"),
        ("session", "3"),
        ("window", "@"),
    ] {
        let mut bad = good.clone();
        bad["result"][field] = value.into();
        cases.push(bad);
    }
    // What a later daemon adds is left out (#1245).
    let later = crate::from_the_future::with_extra_fields(&good);
    let read = |value: &serde_json::Value| parse(&serde_json::to_vec(value).unwrap(), op).unwrap();
    assert_eq!(read(&later), read(&good));
    let mut missing = good.clone();
    missing["result"]
        .as_object_mut()
        .unwrap()
        .remove("semanticPaneId");
    cases.push(missing);
    cases.push(serde_json::json!({"ok":true}));
    cases.push(serde_json::json!({"ok":true,"error":{"code":"bad_request"}}));
    cases.push(serde_json::json!({"ok":false,"result":good["result"].clone()}));
    for case in cases {
        assert!(
            matches!(parse(&serde_json::to_vec(&case).unwrap(), op),
                Err(ChatCreateError::Uncertain { operation_id, .. }) if operation_id == op),
            "{case}"
        );
    }
    let long = "x".repeat(301);
    let refused = serde_json::json!({"ok":false,"error":{"code":"bad_request","message":long}});
    assert!(matches!(
        parse(&serde_json::to_vec(&refused).unwrap(), op),
        Err(ChatCreateError::Refused { message, .. }) if message == "The daemon could not start the chat."
    ));
}

#[test]
fn each_placement_is_sent_as_the_daemon_names_it() {
    for (placement, wire) in [
        (ChatPlacement::Right, "right"),
        (ChatPlacement::Down, "down"),
        (ChatPlacement::Window, "window"),
        (ChatPlacement::Here, "here"),
    ] {
        let sent = body(&ChatCreate {
            workspace_name: "fixture".into(),
            pane: "pane-a".into(),
            placement,
        })
        .unwrap();
        let sent: serde_json::Value = serde_json::from_slice(&sent).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({"target":{"workspaceName":"fixture","semanticPaneId":"pane-a"},
                "harness":"claude-code","placement":wire})
        );
    }
}

/// A refusal's text is the daemon's, shown in a toast: trimmed, at most 300
/// characters, and never with control characters (A5).
#[test]
fn a_refusal_shows_only_bounded_plain_text() {
    let op = Uuid::new_v4();
    let shown = |message: &str| match parse(
        &serde_json::to_vec(
            &serde_json::json!({"ok":false,"error":{"code":"bad_request","message":message}}),
        )
        .unwrap(),
        op,
    ) {
        Err(ChatCreateError::Refused { message, .. }) => message,
        other => panic!("{other:?}"),
    };
    let fallback = "The daemon could not start the chat.";
    assert_eq!(shown("  No such pane.  "), "No such pane.");
    assert_eq!(shown(&"x".repeat(300)), "x".repeat(300));
    assert_eq!(shown(&"x".repeat(301)), fallback);
    for bad in [
        "line\nnext",
        "bell\u{7}",
        "esc\u{1b}[31mred",
        "c1\u{85}mid",
        "tab\there",
        "",
    ] {
        assert_eq!(shown(bad), fallback, "{bad:?}");
    }
}

/// An envelope that carries both a receipt and a refusal is neither: the
/// chat may have started, so it is uncertain, whatever `ok` says (A9).
#[test]
fn a_receipt_beside_a_refusal_is_uncertain() {
    let op = Uuid::new_v4();
    let receipt = serde_json::json!({"chatId":"chat_abcdefABCD12","semanticPaneId":"pane-chat-1",
        "pane":"%1","session":"$1","window":"@1"});
    let refusal = serde_json::json!({"code":"bad_request","message":"No."});
    for ok in [true, false] {
        let both = serde_json::json!({"ok":ok,"result":receipt,"error":refusal});
        assert!(
            matches!(
                parse(&serde_json::to_vec(&both).unwrap(), op),
                Err(ChatCreateError::Uncertain { operation_id, .. }) if operation_id == op
            ),
            "ok: {ok}"
        );
    }
}

/// Starting the agent can take several seconds, so the request waits a
/// minute, not the 10 s other actions get (A7). Pinned on the constant the
/// call passes to `post_resource_with_options`: a socket test would have to
/// hold a request open for over 10 s.
#[test]
fn the_request_waits_a_minute_for_the_agent() {
    assert_eq!(TIMEOUT, Duration::from_secs(60));
}
