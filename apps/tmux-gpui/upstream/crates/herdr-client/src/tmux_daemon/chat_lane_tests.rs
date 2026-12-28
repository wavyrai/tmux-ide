#![allow(clippy::unwrap_used)]
//! The lane against a fake daemon in this process. The fake proves itself,
//! answers the capabilities request, and hands each lane upgrade to the next
//! script in its queue, so a test can drop a lane and see the reconnect.
//! The frames it sends are the ones recorded from the real daemon lane
//! (`chat-lane-recorded.json`).
use super::super::chat_wire::{ChatItem, ChatPhase, ItemId};
use super::*;
use serde_json::{Value, json};
use std::{
    io::{Cursor, Read, Write},
    net::TcpListener,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::mpsc,
};

fn recorded() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../packages/contracts/src/__tests__/fixtures/chat-lane-recorded.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}
fn chat_id() -> ChatId {
    ChatId::try_from("chat_recorded".to_owned()).unwrap()
}

struct Fixture {
    _sandbox: super::super::tests::Sandbox,
    listener: TcpListener,
    source: CatalogSource,
    identity: Value,
}
fn fixture_at(version: &str) -> Fixture {
    let sandbox = super::super::tests::Sandbox::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = sandbox.0.join("daemon.json");
    let record = json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,
        "productVersion":version,"instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt":"2026-12-01T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-private"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let identity = json!({"pid":123,"ok":true,"protocolVersion":4,"productVersion":version,
        "instanceId":record["instanceId"],"startedAt":record["startedAt"]});
    Fixture {
        _sandbox: sandbox,
        listener,
        source: CatalogSource::Local(path),
        identity,
    }
}
/// A daemon of the first release with the chat lane.
fn fixture() -> Fixture {
    fixture_at("2.9.30")
}

/// The request head already read from a socket, then the socket itself.
struct Replay {
    head: Cursor<Vec<u8>>,
    socket: TcpStream,
}
impl Read for Replay {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.head.read(buf)?;
        if n > 0 { Ok(n) } else { self.socket.read(buf) }
    }
}
impl Write for Replay {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.socket.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.socket.flush()
    }
}
fn read_head(socket: &mut TcpStream) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).ok()?;
        bytes.push(byte[0]);
        assert!(bytes.len() < 8192);
    }
    Some(bytes)
}
fn respond(socket: &mut TcpStream, body: &Value, close: bool) {
    let body = body.to_string();
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n{body}",
        body.len(),
        if close { "close" } else { "keep-alive" }
    )
    .unwrap();
}

/// The daemon's side of one lane.
struct Peer(tungstenite::WebSocket<Replay>);
impl Peer {
    fn send(&mut self, value: &Value) {
        self.0
            .send(Message::Text(value.to_string().into()))
            .unwrap();
    }
    /// The next text frame the app sent.
    fn recv(&mut self) -> Value {
        loop {
            match self.0.read().unwrap() {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                Message::Close(_) => panic!("the app closed the lane"),
                _ => {}
            }
        }
    }
    /// Hello in, ready out: what every lane begins with.
    fn greet(&mut self) {
        assert_eq!(self.recv(), json!({"type":"hello","version":1}));
        self.send(&ready());
    }
    /// Holds the lane open until the app goes away.
    fn hold(mut self) {
        while self.0.read().is_ok() {}
    }
}
fn ready() -> Value {
    json!({"type":"ready","version":1,"features":["subscribe","commands"]})
}

type Script = Box<dyn FnOnce(Peer) + Send>;

/// Every request line the fake saw, and whether it carried a credential.
type Seen = mpsc::Receiver<(String, bool)>;

/// A daemon that answers identity proofs and the capabilities request, and
/// runs one script per lane upgrade, in order. An upgrade with no script left
/// is refused.
// tungstenite requires its fixed HTTP ErrorResponse callback type.
#[allow(clippy::result_large_err)]
fn daemon(fixture: &Fixture, capabilities: Value, scripts: Vec<Script>) -> Seen {
    let (seen_tx, seen) = mpsc::channel();
    let scripts = Arc::new(Mutex::new(VecDeque::from(scripts)));
    let listener = fixture.listener.try_clone().unwrap();
    let identity = fixture.identity.clone();
    thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let (identity, capabilities) = (identity.clone(), capabilities.clone());
            let (seen, scripts) = (seen_tx.clone(), scripts.clone());
            thread::spawn(move || {
                socket
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                while let Some(head) = read_head(&mut socket) {
                    let text = String::from_utf8(head.clone()).unwrap();
                    let line = text.lines().next().unwrap_or_default().to_owned();
                    let lower = text.to_ascii_lowercase();
                    let _ = seen.send((line.clone(), lower.contains("\r\nauthorization:")));
                    if line.starts_with("GET /identity ") {
                        respond(&mut socket, &identity, false);
                    } else if line.starts_with("POST /api/v2/capabilities?chatLane=1 ") {
                        let length = lower
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .map_or(0, |n| n.trim().parse::<usize>().unwrap());
                        let mut body = vec![0; length];
                        socket.read_exact(&mut body).unwrap();
                        assert_eq!(body, b"{}");
                        respond(&mut socket, &capabilities, true);
                        return;
                    } else if line.starts_with("GET /api/v2/chat ") {
                        let Some(script) = scripts.lock().unwrap().pop_front() else {
                            return;
                        };
                        let replay = Replay {
                            head: Cursor::new(head),
                            socket: socket.try_clone().unwrap(),
                        };
                        let ws = tungstenite::accept_hdr(
                            replay,
                            |request: &tungstenite::handshake::server::Request,
                             mut response: tungstenite::handshake::server::Response| {
                                let headers = request.headers();
                                assert_eq!(headers["authorization"], "Bearer fixture-private");
                                assert_eq!(headers["sec-websocket-protocol"], "tmux-ide-chat-v1");
                                response.headers_mut().insert(
                                    "Sec-WebSocket-Protocol",
                                    "tmux-ide-chat-v1".parse().unwrap(),
                                );
                                Ok(response)
                            },
                        )
                        .unwrap();
                        script(Peer(ws));
                        return;
                    } else {
                        return;
                    }
                }
            });
        }
    });
    seen
}
fn offer() -> Value {
    json!({"status":"ok","daemon":{},"capabilities":{"chatLane":
        {"version":1,"path":"/api/v2/chat","features":["subscribe","commands"]}}})
}
fn fast() -> Timings {
    Timings {
        unsupported: Duration::from_secs(600),
        first_retry: Duration::from_millis(20),
        max_retry: Duration::from_millis(20),
    }
}
fn until<T>(mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out");
        thread::sleep(Duration::from_millis(2));
    }
}
fn lane(source: CatalogSource) -> ChatLane {
    ChatLane::spawn_with(source, fast(), || {}).unwrap()
}
/// The recorded follow frames up to and including the event with `seq`.
fn follow_until(seq: u64) -> Vec<Value> {
    let mut frames = Vec::new();
    for frame in recorded()["follow"].as_array().unwrap().iter().skip(1) {
        let at = frame["event"]["seq"].as_u64();
        if at.is_some_and(|at| at > seq) {
            break;
        }
        if frame["type"] == "snapshot" || frame["type"] == "event" {
            frames.push(frame.clone());
        }
    }
    frames
}
fn final_snapshot() -> Value {
    recorded()["fresh"][1]["snapshot"].clone()
}
/// The store's items and seq, as the daemon's snapshot JSON would hold them.
fn seq_and_items(lane: &ChatLane) -> (Option<u64>, usize, Option<ChatPhase>) {
    lane.read(&chat_id(), |store| {
        (
            store.seq(),
            store.items().len(),
            store.status().map(|s| s.phase),
        )
    })
    .unwrap()
}
fn matches_final(lane: &ChatLane) -> bool {
    let snapshot = final_snapshot();
    lane.read(&chat_id(), |store| {
        store.seq() == snapshot["seq"].as_u64()
            && store.items().len() == snapshot["items"].as_array().unwrap().len()
            && store.link() == ChatLink::Live
    })
    .unwrap()
}

#[test]
fn an_older_daemon_gets_no_lane_and_no_error() {
    let fixture = fixture();
    let old = json!({"status":"ok","daemon":{},"capabilities":{"remoteBridge":{}}});
    let seen = daemon(&fixture, old, Vec::new());
    let lane = lane(fixture.source);
    until(|| (lane.state() == LaneState::Unsupported).then_some(()));
    assert!(lane.take_error().is_none());
    lane.follow(chat_id());
    assert_eq!(lane.read(&chat_id(), ChatStore::link), Some(ChatLink::Away));
    assert_eq!(
        lane.send(&chat_id(), ChatCommand::Cancel),
        Err(SendError::NotLive)
    );
    drop(lane);
    let lines: Vec<String> = seen.try_iter().map(|(line, _)| line).collect();
    assert!(lines.iter().any(|l| l.contains("chatLane=1")), "{lines:?}");
    assert!(
        lines.iter().all(|l| !l.contains("/api/v2/chat ")),
        "{lines:?}"
    );
}

/// The lane ships in 2.9.30. An earlier daemon, a pre-release or a version
/// that is not a release number is never asked, even one that would offer it.
#[test]
fn a_daemon_before_the_lane_release_is_never_asked() {
    for version in ["2.9.28", "2.9.29", "2.9.30-rc.1", "2.9", "2.10.0x"] {
        let fixture = fixture_at(version);
        let seen = daemon(&fixture, offer(), Vec::new());
        let lane = lane(fixture.source);
        until(|| (lane.state() == LaneState::Unsupported).then_some(()));
        drop(lane);
        let lines: Vec<String> = seen.try_iter().map(|(line, _)| line).collect();
        assert!(
            lines
                .iter()
                .all(|l| !l.contains("chatLane") && !l.contains("/api/v2/chat")),
            "{version}: {lines:?}"
        );
    }
    for version in ["2.9.30", "2.9.100", "2.10.0", "3.0.0"] {
        let fixture = fixture_at(version);
        let none = json!({"status":"ok","daemon":{},"capabilities":{}});
        let seen = daemon(&fixture, none, Vec::new());
        let lane = lane(fixture.source);
        until(|| (lane.state() == LaneState::Unsupported).then_some(()));
        drop(lane);
        let lines: Vec<String> = seen.try_iter().map(|(line, _)| line).collect();
        assert!(lines.iter().any(|l| l.contains("chatLane=1")), "{version}");
    }
}

#[test]
fn a_followed_chat_gets_its_snapshot_then_live_events() {
    let fixture = fixture();
    let (subscribed_tx, subscribed) = mpsc::channel();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        subscribed_tx.send(peer.recv()).unwrap();
        for frame in follow_until(33) {
            peer.send(&frame);
        }
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let (woke_tx, woke) = mpsc::channel();
    let lane = ChatLane::spawn_with(fixture.source, fast(), move || {
        let _ = woke_tx.send(());
    })
    .unwrap();
    lane.follow(chat_id());
    assert_eq!(
        subscribed.recv_timeout(Duration::from_secs(10)).unwrap(),
        json!({"type":"subscribe","chatId":"chat_recorded","afterSeq":null})
    );
    until(|| matches_final(&lane).then_some(()));
    assert_eq!(lane.state(), LaneState::Live);
    assert!(woke.try_recv().is_ok());
    let text = lane
        .read(&chat_id(), |store| match store.item(ItemId(3)) {
            Some(ChatItem::AgentText(item)) => item.text.clone(),
            other => panic!("{other:?}"),
        })
        .unwrap();
    assert_eq!(text, "Hello world");
}

/// Card #894, done-when 2: a reconnect resubscribes with the last seq, and the
/// chat ends where a viewer that never left did: no gap, no event twice. A
/// command the dropped lane never answered comes back as lost.
#[test]
fn a_reconnect_resubscribes_from_the_last_seq() {
    let fixture = fixture();
    let (asked_tx, asked) = mpsc::channel();
    let first: Script = Box::new(move |mut peer| {
        peer.greet();
        assert_eq!(peer.recv()["afterSeq"], Value::Null);
        for frame in follow_until(17) {
            peer.send(&frame);
        }
        // A command arrives; the lane drops before its answer.
        asked_tx.send(peer.recv()).unwrap();
        drop(peer);
    });
    let (resubscribed_tx, resubscribed) = mpsc::channel();
    let (checked_tx, checked) = mpsc::channel::<()>();
    let second: Script = Box::new(move |mut peer| {
        // The lane is not live again before the test looked at it.
        checked.recv().unwrap();
        peer.greet();
        let subscribe = peer.recv();
        resubscribed_tx.send(subscribe.clone()).unwrap();
        let resume = recorded()["resume"].clone();
        assert_eq!(subscribe["afterSeq"], resume["afterSeq"]);
        for frame in resume["frames"].as_array().unwrap().iter().skip(1) {
            peer.send(frame);
        }
        // A live event the catch-up already held changes nothing.
        let last = recorded()["follow"]
            .as_array()
            .unwrap()
            .iter()
            .rfind(|f| f["event"]["seq"] == 33)
            .unwrap()
            .clone();
        peer.send(&last);
        peer.hold();
    });
    daemon(&fixture, offer(), vec![first, second]);
    let lane = lane(fixture.source);
    lane.follow(chat_id());
    until(|| (seq_and_items(&lane).0 == Some(17)).then_some(()));
    let request = until(|| lane.send(&chat_id(), ChatCommand::Cancel).ok());
    let asked = asked.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(asked["requestId"], json!(format!("r{}", request.0)));
    let replies = until(|| Some(lane.take_replies()).filter(|r| !r.is_empty()));
    assert_eq!(
        replies,
        vec![CommandReply {
            request,
            chat_id: chat_id(),
            outcome: CommandOutcome::Lost
        }]
    );
    // While the link is down the chat keeps what it had and says it is away.
    // It may be connecting again by now, so its own log says that it was down.
    let down = LaneState::Down { failures: 1 };
    assert!(lane.shared.state().transitions.contains(&down));
    assert_eq!(
        lane.read(&chat_id(), |s| (s.link(), s.seq())).unwrap(),
        (ChatLink::Away, Some(17))
    );
    assert_eq!(
        lane.send(&chat_id(), ChatCommand::Cancel),
        Err(SendError::NotLive)
    );
    checked_tx.send(()).unwrap();
    assert_eq!(
        resubscribed.recv_timeout(Duration::from_secs(10)).unwrap(),
        json!({"type":"subscribe","chatId":"chat_recorded","afterSeq":17})
    );
    until(|| matches_final(&lane).then_some(()));
    let snapshot = final_snapshot();
    let (ids, revisions_held) = lane
        .read(&chat_id(), |store| {
            (
                serde_json::to_value(store.items().iter().map(|i| i.id().0).collect::<Vec<_>>())
                    .unwrap(),
                store.items().iter().map(|i| i.head().revision).sum::<u64>(),
            )
        })
        .unwrap();
    let expected: Vec<u64> = snapshot["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap()[1..].parse().unwrap())
        .collect();
    assert_eq!(ids, json!(expected));
    let revisions: u64 = snapshot["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["revision"].as_u64().unwrap())
        .sum();
    assert_eq!(revisions_held, revisions);
    assert_eq!(lane.state(), LaneState::Live);
}

/// A store that can't apply an event in order asks for a snapshot on the
/// same lane, and the snapshot repairs it.
#[test]
fn a_gap_resubscribes_for_a_snapshot() {
    let fixture = fixture();
    let (again_tx, again) = mpsc::channel();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        peer.recv();
        let frames = follow_until(5);
        peer.send(&frames[0]);
        // seq 4 left out: seq 5 does not follow 3.
        let five = frames.iter().find(|f| f["event"]["seq"] == 5).unwrap();
        peer.send(five);
        let subscribe = peer.recv();
        again_tx.send(subscribe).unwrap();
        peer.send(&recorded()["fresh"][1]);
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = lane(fixture.source);
    lane.follow(chat_id());
    assert_eq!(
        again.recv_timeout(Duration::from_secs(10)).unwrap(),
        json!({"type":"subscribe","chatId":"chat_recorded","afterSeq":null})
    );
    until(|| matches_final(&lane).then_some(()));
}

/// A catch-up that does not start at the store's seq can't be applied; the
/// lane asks for a snapshot instead.
#[test]
fn a_catchup_from_another_seq_resubscribes_for_a_snapshot() {
    let fixture = fixture();
    let (again_tx, again) = mpsc::channel();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        peer.recv();
        peer.send(&follow_until(3)[0]);
        let mut catchup = recorded()["resume"]["frames"][1].clone();
        assert_eq!(catchup["type"], "catchup");
        catchup["afterSeq"] = json!(17);
        peer.send(&catchup);
        again_tx.send(peer.recv()).unwrap();
        peer.send(&recorded()["fresh"][1]);
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = lane(fixture.source);
    lane.follow(chat_id());
    assert_eq!(
        again.recv_timeout(Duration::from_secs(10)).unwrap(),
        json!({"type":"subscribe","chatId":"chat_recorded","afterSeq":null})
    );
    until(|| matches_final(&lane).then_some(()));
}

/// A lane that reached ready starts its backoff again when it drops; only
/// failures in a row grow the wait. Two lanes go live and drop, then the
/// daemon refuses the upgrade: failures 1, 1, then 2.
#[test]
fn a_lane_that_was_live_starts_its_backoff_again() {
    let fixture = fixture();
    let live_then_drop = || -> Script {
        Box::new(|mut peer| {
            peer.greet();
            thread::sleep(Duration::from_millis(30));
            drop(peer);
        })
    };
    daemon(&fixture, offer(), vec![live_then_drop(), live_then_drop()]);
    let timings = Timings {
        first_retry: Duration::from_millis(200),
        max_retry: Duration::from_millis(200),
        ..fast()
    };
    let lane = ChatLane::spawn_with(fixture.source, timings, || {}).unwrap();
    // The lane's own log of what it entered: Live and each Down, in order.
    let seen = until(|| {
        let seen: Vec<LaneState> = lane
            .shared
            .state()
            .transitions
            .iter()
            .copied()
            .filter(|state| matches!(state, LaneState::Live | LaneState::Down { .. }))
            .collect();
        (seen.len() >= 5).then_some(seen)
    });
    assert_eq!(
        seen[..5],
        [
            LaneState::Live,
            LaneState::Down { failures: 1 },
            LaneState::Live,
            LaneState::Down { failures: 1 },
            LaneState::Down { failures: 2 },
        ]
    );
}

#[test]
fn commands_go_out_and_their_answers_come_back() {
    let fixture = fixture();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        peer.recv();
        peer.send(&recorded()["fresh"][1]);
        let prompt = peer.recv();
        assert_eq!(prompt["command"]["type"], "prompt");
        assert_eq!(prompt["command"]["text"], "hi");
        peer.send(&json!({"type":"result","requestId":prompt["requestId"],"turn":6}));
        let answer = peer.recv();
        assert_eq!(
            answer["command"],
            json!({"type":"answer","key":"p1","optionId":"allow"})
        );
        peer.send(&json!({"type":"refused","requestId":answer["requestId"],
            "reason":"already_answered"}));
        // An answer to a request this app never made is ignored.
        peer.send(&json!({"type":"result","requestId":"r999"}));
        peer.send(&json!({"type":"result","requestId":"other-client"}));
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = lane(fixture.source);
    let stranger = ChatId::try_from("chat_stranger".to_owned()).unwrap();
    assert_eq!(
        lane.send(&stranger, ChatCommand::Cancel),
        Err(SendError::NotFollowed)
    );
    lane.follow(chat_id());
    until(|| matches_final(&lane).then_some(()));
    assert_eq!(
        lane.send(
            &chat_id(),
            ChatCommand::Prompt {
                client_msg_id: "m1".into(),
                text: String::new()
            }
        ),
        Err(SendError::Invalid(ChatWireError::Command))
    );
    let prompt = lane.send(&chat_id(), ChatCommand::prompt("hi")).unwrap();
    let answer = lane
        .send(
            &chat_id(),
            ChatCommand::Answer {
                key: super::super::chat_wire::PermissionKey(1),
                option_id: "allow".into(),
            },
        )
        .unwrap();
    let mut replies = Vec::new();
    until(|| {
        replies.extend(lane.take_replies());
        (replies.len() >= 2).then_some(())
    });
    thread::sleep(Duration::from_millis(50));
    replies.extend(lane.take_replies());
    assert_eq!(
        replies,
        vec![
            CommandReply {
                request: prompt,
                chat_id: chat_id(),
                outcome: CommandOutcome::Done { turn: Some(6) }
            },
            CommandReply {
                request: answer,
                chat_id: chat_id(),
                outcome: CommandOutcome::Refused(CommandRefusal::AlreadyAnswered)
            },
        ]
    );
}

#[test]
fn unfollow_unsubscribes_and_a_refused_chat_says_why() {
    let fixture = fixture();
    let (unsubscribed_tx, unsubscribed) = mpsc::channel();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        let first = peer.recv();
        peer.send(&json!({"type":"subscribe.refused","chatId":first["chatId"],
            "reason":"unknown_chat"}));
        let second = peer.recv();
        peer.send(&json!({"type":"snapshot","chatId":second["chatId"],
            "snapshot":final_snapshot()}));
        unsubscribed_tx.send(peer.recv()).unwrap();
        // Late frames for a chat no longer followed are ignored.
        for frame in follow_until(33).into_iter().skip(1) {
            peer.send(&frame);
        }
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = lane(fixture.source);
    let gone = ChatId::try_from("chat_gone".to_owned()).unwrap();
    lane.follow(gone.clone());
    until(|| (lane.read(&gone, ChatStore::link) == Some(ChatLink::UnknownChat)).then_some(()));
    lane.follow(chat_id());
    until(|| matches_final(&lane).then_some(()));
    lane.unfollow(&chat_id());
    assert_eq!(
        unsubscribed.recv_timeout(Duration::from_secs(10)).unwrap(),
        json!({"type":"unsubscribe","chatId":"chat_recorded"})
    );
    assert!(lane.read(&chat_id(), ChatStore::seq).is_none());
    thread::sleep(Duration::from_millis(50));
    assert_eq!(lane.state(), LaneState::Live);
}

/// What ended a lane whose daemon ran `script`. The lane never tries again
/// here: a second try finds no script left, and its error would take the place
/// of the first one before the test reads it.
fn failed_by(script: Script) -> ChatLaneError {
    let fixture = fixture();
    daemon(&fixture, offer(), vec![script]);
    let once = Timings {
        first_retry: Duration::from_secs(3600),
        max_retry: Duration::from_secs(3600),
        ..fast()
    };
    let lane = ChatLane::spawn_with(fixture.source, once, || {}).unwrap();
    until(|| matches!(lane.state(), LaneState::Down { .. }).then_some(()));
    lane.take_error().unwrap()
}

#[test]
fn a_frame_before_ready_or_a_ready_for_another_version_fails_the_lane() {
    let error = failed_by(Box::new(|mut peer| {
        peer.recv();
        peer.send(&recorded()["fresh"][1]);
        peer.hold();
    }));
    assert!(
        matches!(error, ChatLaneError::Protocol(ChatWireError::Malformed)),
        "{error:?}"
    );
    let error = failed_by(Box::new(|mut peer| {
        peer.recv();
        peer.send(&json!({"type":"ready","version":2,"features":["subscribe","commands"]}));
        peer.hold();
    }));
    assert!(
        matches!(error, ChatLaneError::Protocol(ChatWireError::Version)),
        "{error:?}"
    );
    let error = failed_by(Box::new(|mut peer| {
        peer.greet();
        peer.send(&ready());
        peer.hold();
    }));
    assert!(matches!(error, ChatLaneError::Protocol(_)), "{error:?}");
}

/// The daemon never sends a frame over 16 MiB (its buffer cap); one byte
/// more ends the lane, even of a kind the lane would ignore.
#[test]
fn a_frame_over_the_message_cap_ends_the_lane() {
    let (survived_tx, survived) = mpsc::channel();
    let error = failed_by(Box::new(move |mut peer| {
        peer.greet();
        let frame = |len: usize| {
            let head = r#"{"type":"future.kind","pad":""#;
            format!("{head}{}\"}}", "x".repeat(len - head.len() - 2))
        };
        const CAP: usize = 16 * 1024 * 1024;
        peer.0.send(Message::Text(frame(CAP).into())).unwrap();
        peer.send(&json!({"type":"subscribe.refused","chatId":"chat_x","reason":"unknown_chat"}));
        survived_tx.send(()).unwrap();
        let _ = peer.0.send(Message::Text(frame(CAP + 1).into()));
        peer.hold();
    }));
    survived.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(matches!(error, ChatLaneError::Socket(_)), "{error:?}");
}

/// Waits between connections grow 2 s, 4 s, … up to a minute.
#[test]
fn the_wait_after_failures_doubles_up_to_a_minute() {
    let timings = Timings::default();
    let waits: Vec<u64> = [1, 2, 3, 4, 5, 6, 7, 40]
        .map(|failures| timings.after(failures).as_secs())
        .into();
    assert_eq!(waits, [2, 4, 8, 16, 32, 60, 60, 60]);
    assert_eq!(timings.unsupported, Duration::from_secs(600));
}

/// An idle lane sleeps in poll: no busy loop between frames, and a command
/// still goes out at once.
#[test]
fn an_idle_lane_sleeps_until_the_app_or_the_daemon_has_something() {
    let fixture = fixture();
    let (got_tx, got) = mpsc::channel();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        peer.recv();
        peer.send(&recorded()["fresh"][1]);
        got_tx.send(peer.recv()).unwrap();
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = lane(fixture.source);
    lane.follow(chat_id());
    until(|| matches_final(&lane).then_some(()));
    let before = lane.shared.turns.load(Ordering::Relaxed);
    thread::sleep(Duration::from_millis(500));
    let idle = lane.shared.turns.load(Ordering::Relaxed) - before;
    assert!(idle <= 4, "{idle} turns while idle");
    let sent = Instant::now();
    lane.send(&chat_id(), ChatCommand::Cancel).unwrap();
    got.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(
        sent.elapsed() < Duration::from_millis(250),
        "{:?}",
        sent.elapsed()
    );
}

/// The lane socket proves the daemon itself before the bearer goes out, as
/// the bridge's does (#860): a different daemon behind the same port gets no
/// credential, and the lane never upgrades.
#[test]
fn a_changed_identity_on_the_lane_socket_receives_no_credential() {
    let fixture = fixture();
    let listener = fixture.listener.try_clone().unwrap();
    let identity = fixture.identity.clone();
    let (seen_tx, seen) = mpsc::channel::<(String, bool)>();
    let offered = Arc::new(AtomicBool::new(false));
    let proofs_after_offer = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let (identity, seen_tx) = (identity.clone(), seen_tx.clone());
            let (offered, proofs_after_offer) = (offered.clone(), proofs_after_offer.clone());
            thread::spawn(move || {
                while let Some(head) = read_head(&mut socket) {
                    let text = String::from_utf8(head).unwrap();
                    let line = text.lines().next().unwrap_or_default().to_owned();
                    let lower = text.to_ascii_lowercase();
                    let _ = seen_tx.send((line.clone(), lower.contains("\r\nauthorization:")));
                    if line.starts_with("GET /identity ") {
                        let mut answer = identity.clone();
                        // After the offer the owner is proved again, then the
                        // lane socket itself: that second proof finds another daemon.
                        if offered.load(Ordering::SeqCst)
                            && proofs_after_offer.fetch_add(1, Ordering::SeqCst) == 1
                        {
                            answer["instanceId"] = json!(uuid::Uuid::new_v4().to_string());
                        }
                        respond(&mut socket, &answer, false);
                    } else if line.starts_with("POST /api/v2/capabilities?chatLane=1 ") {
                        let length = lower
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .map_or(0, |n| n.trim().parse::<usize>().unwrap());
                        let mut body = vec![0; length];
                        socket.read_exact(&mut body).unwrap();
                        offered.store(true, Ordering::SeqCst);
                        respond(&mut socket, &offer(), true);
                        return;
                    } else {
                        return;
                    }
                }
            });
        }
    });
    let lane = lane(fixture.source);
    until(|| matches!(lane.state(), LaneState::Down { .. }).then_some(()));
    let error = lane.take_error().unwrap();
    assert!(matches!(error, ChatLaneError::Identity(_)), "{error:?}");
    drop(lane);
    thread::sleep(Duration::from_millis(50));
    let seen: Vec<(String, bool)> = seen.try_iter().collect();
    assert!(
        seen.iter().any(|(l, _)| l.contains("chatLane=1")),
        "{seen:?}"
    );
    for (line, authorized) in &seen {
        assert!(!line.contains("/api/v2/chat "), "{seen:?}");
        assert!(
            !authorized || line.starts_with("POST /api/v2/capabilities"),
            "a credential went out: {seen:?}"
        );
    }
}

#[test]
fn a_chats_saving_problem_reaches_its_store_and_goes() {
    let fixture = fixture();
    let (go, wait) = mpsc::channel::<()>();
    let script: Script = Box::new(move |mut peer| {
        peer.greet();
        peer.recv();
        for frame in follow_until(33) {
            peer.send(&frame);
        }
        for chat in ["chat_other", "chat_recorded"] {
            peer.send(&json!({"type":"history.saving","chatId":chat,
                "problem":{"reason":"disk_full","folder":"/chats"}}));
        }
        wait.recv().unwrap();
        peer.send(&json!({"type":"history.saving","chatId":"chat_recorded","problem":null}));
        peer.hold();
    });
    daemon(&fixture, offer(), vec![script]);
    let lane = ChatLane::spawn_with(fixture.source, fast(), || {}).unwrap();
    lane.follow(chat_id());
    let failing = |store: &ChatStore| store.saving_problem().is_some();
    until(|| lane.read(&chat_id(), failing).filter(|failing| *failing));
    assert!(matches_final(&lane), "the chat itself is unchanged");
    go.send(()).unwrap();
    until(|| lane.read(&chat_id(), failing).filter(|failing| !failing));
}
