#![allow(clippy::unwrap_used)]
//! A reader scrolls faster than the owner answers (#1000): the newest place
//! waits for the request that is running, and is not refused.
use super::super::agents::quiet_link_fixture::window;
use super::*;
use std::{
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
};

const ROUTE: &str = "b987f903-e864-43dd-8591-8d0a464ca6e8";
const GENERATION: &str = "12345678-1234-4234-8234-123456789abc";
const LIVE: &str = "live-session.0123456789abcdef0123";

fn reading() -> (
    Local,
    mpsc::Receiver<Incoming>,
    mpsc::SyncSender<Command>,
    mpsc::Receiver<Command>,
) {
    let (mut local, events) = window(true);
    let route = local.active.as_mut().unwrap();
    route.id = ROUTE.into();
    route.target.live = LIVE.into();
    route.target.scope.generation = GENERATION.into();
    local.state.selected_pane = Some("pane".into());
    let (commands, input) = mpsc::sync_channel(8);
    (local, events, commands, input)
}
fn save(operation_id: u64) -> Command {
    let body = serde_json::json!({"version":1,"liveSessionId":LIVE,
        "proof":{"workspaceName":"fixture","semanticPaneId":"pane","generation":GENERATION,
            "incarnation":"one","revision":1,"stateHash":"0000000000000001"},
        "operation":{"kind":"capture","historyIndex":operation_id}});
    Command::NativeHistory {
        version: 1,
        id: ROUTE.into(),
        request: 7,
        operation_id,
        body: body.to_string(),
    }
}
fn running(local: &Local) -> Option<u64> {
    match &local.stage {
        Some(Stage::History { operation_id, .. }) => Some(*operation_id),
        _ => None,
    }
}
fn answers(events: &mpsc::Receiver<Incoming>) -> usize {
    (events.try_iter())
        .filter(|event| matches!(event, Incoming::History(_)))
        .count()
}
/// The places that got a failed answer. Panics on an answer to anything else.
fn failed(events: &mpsc::Receiver<Incoming>) -> Vec<u64> {
    (events.try_iter())
        .filter_map(|event| match event {
            Incoming::History(response) => {
                assert!(response.failed());
                Some(response.operation_id)
            }
            Incoming::NativeOwner(_) | Incoming::Editor(_) => panic!("the action was refused"),
            _ => None,
        })
        .collect()
}
/// Turns until the running request has its answer. No daemon is there, so it
/// fails, as it does on a timeout.
fn answered(local: &mut Local, events: &mpsc::Receiver<Incoming>, input: &mpsc::Receiver<Command>) {
    let started = Instant::now();
    while answers(events) == 0 {
        assert!(started.elapsed() < Duration::from_secs(10), "no answer");
        local.turn(input).unwrap();
    }
}

#[test]
fn only_the_newest_place_waits_and_goes_when_the_running_request_fails() {
    let (mut local, events, _commands, input) = reading();
    local.command(save(1)).unwrap();
    local.submitted = true;
    for operation in 2..=3 {
        local.command(save(operation)).unwrap();
    }
    assert_eq!(running(&local), Some(1));
    assert_eq!(answers(&events), 0, "no place is refused");
    local.submitted = false;
    answered(&mut local, &events, &input);
    assert_eq!(running(&local), Some(3));
}

#[test]
fn a_place_that_was_not_sent_yet_is_replaced_by_a_newer_one() {
    let (mut local, events, _commands, _input) = reading();
    for operation in 1..=2 {
        local.command(save(operation)).unwrap();
    }
    assert_eq!(running(&local), Some(2));
    assert!(local.waiting_history.is_none());
    assert_eq!(answers(&events), 0);
}

#[test]
fn a_place_does_not_wait_for_other_work_of_the_link() {
    let (mut local, events, _commands, _input) = reading();
    local.stage = Some(Stage::Servers);
    local.command(save(1)).unwrap();
    assert_eq!(failed(&events), [1]);
    assert!(local.waiting_history.is_none());
}

/// New window, new agent and open in editor, as the terminal loop sends them.
fn actions() -> [(&'static str, Command); 3] {
    use crate::tmux_snapshot::{browser_native_editor as editor, browser_native_owner as owner};
    let owner = |action| Command::NativeOwnerAction {
        request: owner::Request {
            version: 1,
            id: ROUTE.into(),
            request: 7,
            sequence: 1,
            operation_id: uuid::Uuid::new_v4().to_string(),
            live_session_id: LIVE.into(),
            generation: GENERATION.into(),
            pane: "pane".into(),
            action,
        },
    };
    let editor = Command::NativeEditorOpen {
        value: editor::Request {
            version: 1,
            id: ROUTE.into(),
            request: 7,
            sequence: 1,
            operation_id: uuid::Uuid::new_v4().to_string(),
            presence_revision: 0,
            pane: "pane".into(),
            generation: GENERATION.into(),
            incarnation: "one".into(),
        },
    };
    let agent = owner::Action::NewAgent {
        name: "helper".into(),
        harness: owner::Harness::Claude,
    };
    [
        ("window", owner(owner::Action::NewWindow)),
        ("agent", owner(agent)),
        ("editor", editor),
    ]
}
fn acts(local: &Local) -> bool {
    matches!(
        local.stage,
        Some(Stage::Owner { .. } | Stage::Editor { .. })
    )
}

#[test]
fn an_action_goes_before_the_running_place_and_the_waiting_one() {
    for (name, action) in actions() {
        let (mut local, events, _commands, _input) = reading();
        local.command(save(1)).unwrap();
        // The first is on its way; the action must be sent all the same.
        local.submitted = true;
        local.command(save(2)).unwrap();
        local.command(action).unwrap();
        assert!(acts(&local) && !local.submitted, "{name}");
        assert!(local.waiting_history.is_none(), "{name}");
        // Only the failed newest place: the action itself is not refused.
        assert_eq!(failed(&events), [2], "{name}");
    }
}

#[test]
fn an_action_goes_before_a_place_that_had_waited() {
    for (name, action) in actions() {
        let (mut local, events, _commands, input) = reading();
        local.command(save(1)).unwrap();
        local.submitted = true;
        local.command(save(2)).unwrap();
        local.submitted = false;
        answered(&mut local, &events, &input);
        assert_eq!(running(&local), Some(2), "{name}");
        local.command(action).unwrap();
        assert!(acts(&local) && !local.submitted, "{name}");
        assert_eq!(failed(&events), [2], "{name}");
    }
}

#[test]
fn a_waiting_place_is_dropped_with_its_pane_or_its_session() {
    let pane = |local: &mut Local| {
        local
            .command(Command::NativePaneSelected {
                id: ROUTE.into(),
                from_request: 7,
                request: 8,
                pane: "other".into(),
            })
            .unwrap();
    };
    let session = |local: &mut Local| local.navigate().unwrap();
    for leave in [&pane as &dyn Fn(&mut Local), &session] {
        let (mut local, _events, _commands, _input) = reading();
        local.command(save(1)).unwrap();
        local.submitted = true;
        local.command(save(2)).unwrap();
        leave(&mut local);
        assert_eq!(running(&local), None);
        local.start_waiting_history();
        assert_eq!(running(&local), None);
        assert!(local.waiting_history.is_none());
    }
}

#[test]
fn a_place_of_another_pane_is_refused_and_does_not_wait() {
    let (mut local, events, _commands, _input) = reading();
    local.command(save(1)).unwrap();
    local.state.selected_pane = Some("other".into());
    local.command(save(2)).unwrap();
    assert_eq!(answers(&events), 1);
    assert!(local.waiting_history.is_none());
}

/// A daemon on loopback with one server. It says which request came in, and
/// answers a save after `SAVE_TAKES`; what an action asks gets a 500.
const SAVE_TAKES: Duration = Duration::from_millis(150);
const SERVER: &str = "tmux-server.0123456789abcdef0123456789abcdef";
fn daemon() -> (tempfile::TempDir, mpsc::Receiver<String>) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut identity = serde_json::json!({"protocolVersion": 4, "productVersion": "2.9.12",
        "instanceId": "d9c81ebd-5785-45a3-9206-a2aa497d68fc", "startedAt": "2026-11-25T12:00:00Z",
        "pid": std::process::id()});
    let mut record = identity.clone();
    record["port"] = listener.local_addr().unwrap().port().into();
    record["bindHostname"] = "127.0.0.1".into();
    record["authToken"] = "fixture-token".into();
    let mut file = (std::fs::OpenOptions::new().write(true).create_new(true))
        .mode(0o600)
        .open(dir.path().join("daemon.json"))
        .unwrap();
    file.write_all(record.to_string().as_bytes()).unwrap();
    identity["ok"] = true.into();
    let (asked, requests) = mpsc::channel();
    std::thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let wait = Some(Duration::from_secs(3));
            socket.set_read_timeout(wait).unwrap();
            let (mut head, mut byte) = (Vec::new(), [0]);
            while !head.ends_with(b"\r\n\r\n") && socket.read_exact(&mut byte).is_ok() {
                head.push(byte[0]);
            }
            let head = String::from_utf8_lossy(&head).to_lowercase();
            let length = (head.lines())
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |n| n.trim().parse().unwrap());
            let _ = socket.read_exact(&mut vec![0; length]);
            let path = head.split_whitespace().nth(1).unwrap_or_default();
            // The test is over once nobody listens.
            if asked.send(path.to_owned()).is_err() {
                return;
            }
            let scope = serde_json::json!({"serverId": SERVER, "generation": GENERATION});
            let (status, body) = match path {
                "/identity" => (200, identity.clone()),
                "/api/v1/tmux-servers" => {
                    let mut server = scope;
                    server["state"] = "online".into();
                    server["label"] = "default".into();
                    (200, serde_json::json!({"version": 1, "servers": [server]}))
                }
                path if path.ends_with("/history-anchor") => {
                    std::thread::sleep(SAVE_TAKES);
                    let result = serde_json::json!({"status": "captured", "token": ROUTE});
                    let body = serde_json::json!({"version":1,"server":scope,"result":result});
                    (200, body)
                }
                _ => (500, serde_json::json!({})),
            };
            let body = body.to_string();
            let _ = write!(
                socket,
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (dir, requests)
}

/// Without the cancel in the worker, the action is handed the save's answer,
/// which ends the link.
#[test]
fn an_action_gets_its_own_answer_while_a_save_is_out() {
    for (name, action) in actions() {
        let (dir, requests) = daemon();
        let (mut local, events, _commands, input) = reading();
        local.worker = CatalogWorker::spawn(dir.path().join("daemon.json")).unwrap();
        local.active.as_mut().unwrap().target.scope.server_id = SERVER.into();
        local.command(save(1)).unwrap();
        let limit = Instant::now() + Duration::from_secs(10);
        while !(requests.try_iter()).any(|path| path.ends_with("/history-anchor")) {
            assert!(Instant::now() < limit, "{name}: the save was never sent");
            local.turn(&input).unwrap();
        }
        assert!(local.submitted, "{name}");
        local.command(action).unwrap();
        let mut own = 0;
        while own == 0 {
            assert!(Instant::now() < limit, "{name}: no answer");
            local.turn(&input).unwrap();
            for event in events.try_iter() {
                match event {
                    Incoming::NativeOwner(_) | Incoming::Editor(_) => own += 1,
                    Incoming::History(response) => assert!(response.failed(), "{name}"),
                    _ => {}
                }
            }
        }
        // Its own: the daemon was asked for the action before it came.
        assert!(
            (requests.try_iter()).any(|path| path.contains("/pane")),
            "{name}: the action was never sent"
        );
        assert!(local.recovery.is_none() && local.active.is_some(), "{name}");
    }
}
