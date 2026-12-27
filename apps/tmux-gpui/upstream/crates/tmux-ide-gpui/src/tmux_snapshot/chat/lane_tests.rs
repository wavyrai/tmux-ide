//! The chat panel against a real S4 lane and a fake daemon (#895).
//!
//! The fake runs in this process: it proves itself, offers the lane, and
//! hands the test each lane it accepts after hello and ready. It serves the
//! frames recorded from the real daemon (`chat-lane-recorded.json`). The
//! window's [`Conn`] drives a [`ChatPane`] as `tick_chat` does: `sync`, then
//! `pump`, on the test thread, while the lane runs on its own.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::conn::{Conn, Lane, Spawn};
use crate::chat_kit::{
    model::{Answer, Asked, Item, Link, Machine, SendKind},
    pane::{ChatPane, Event},
};
use gpui::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, StyleRefinement,
    Styled as _, TestAppContext, VisualTestContext, Window, div, px, size,
};
use herdr_client::tmux_daemon::{CatalogSource, ChatHarness, ChatId, ChatLane, LaneState};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{Cursor, ErrorKind, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    rc::Rc,
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};
use tungstenite::{Message, handshake::server};

/// The longest any one wait may take, except the lane's reconnect.
const WAIT: Duration = Duration::from_secs(5);

fn recorded() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../packages/contracts/src/__tests__/fixtures/chat-lane-recorded.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn chat_id() -> ChatId {
    ChatId::try_from("chat_recorded".to_owned()).unwrap()
}

/// The recorded follow frames up to and including the event with `seq`.
fn follow_until(seq: u64) -> Vec<Value> {
    recorded()["follow"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .take_while(|f| f["event"]["seq"].as_u64().is_none_or(|at| at <= seq))
        .filter(|f| f["type"] == "snapshot" || f["type"] == "event")
        .cloned()
        .collect()
}

/// The recorded follow event with `seq`.
fn event(seq: u64) -> Value {
    recorded()["follow"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["event"]["seq"] == seq)
        .unwrap()
        .clone()
}

/// The recorded catch-up, cut to start after `seq`.
fn catchup_after(seq: u64) -> Value {
    let mut catchup = recorded()["resume"]["frames"][1].clone();
    assert_eq!(catchup["type"], "catchup");
    let events: Vec<Value> = catchup["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["seq"].as_u64().unwrap() > seq)
        .cloned()
        .collect();
    catchup["afterSeq"] = json!(seq);
    catchup["events"] = json!(events);
    catchup
}

/// The chat's last snapshot, as the frame for `chat`.
fn snapshot_for(chat: &str) -> Value {
    let mut frame = recorded()["fresh"][1].clone();
    frame["chatId"] = json!(chat);
    frame["snapshot"]["chatId"] = json!(chat);
    frame
}

/// What the test tells a lane's daemon side.
enum Out {
    Send(Value),
    Drop,
}

/// The daemon's side of one lane, after hello and ready.
struct Peer {
    from_app: mpsc::Receiver<Value>,
    to_app: mpsc::Sender<Out>,
}
impl Peer {
    fn send(&self, frame: &Value) {
        self.to_app.send(Out::Send(frame.clone())).unwrap();
    }
    fn send_all(&self, frames: &[Value]) {
        for frame in frames {
            self.send(frame);
        }
    }
    /// The next frame the app sent.
    fn recv(&self, what: &str) -> Value {
        self.from_app
            .recv_timeout(WAIT)
            .unwrap_or_else(|e| panic!("the daemon waited for {what}: {e}"))
    }
    /// No frame for a while.
    fn quiet(&self, what: &str) {
        if let Ok(frame) = self.from_app.recv_timeout(Duration::from_millis(200)) {
            panic!("{what}, but the app sent {frame}");
        }
    }
    /// Drops the socket under the lane.
    fn drop_socket(self) {
        self.to_app.send(Out::Drop).unwrap();
    }
}

/// A daemon of the first release with the lane, on 127.0.0.1.
struct Daemon {
    _dir: tempfile::TempDir,
    source: CatalogSource,
    lanes: mpsc::Receiver<Peer>,
}
impl Daemon {
    /// The next lane the app opens.
    fn lane(&self, within: Duration, what: &str) -> Peer {
        self.lanes
            .recv_timeout(within)
            .unwrap_or_else(|e| panic!("the daemon waited for {what}: {e}"))
    }
}

fn daemon() -> Daemon {
    let dir = tempfile::tempdir().unwrap();
    // The lane reads only a record in a private directory.
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = dir.path().join("daemon.json");
    // A live pid: the lane sends no credential once the owner is gone.
    let pid = std::process::id();
    let record = json!({"pid":pid,"port":listener.local_addr().unwrap().port(),
        "protocolVersion":4,"productVersion":"2.9.30",
        "instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt":"2026-12-01T02:00:00Z","bindHostname":"127.0.0.1",
        "authToken":"fixture-private"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let identity = json!({"pid":pid,"ok":true,"protocolVersion":4,"productVersion":"2.9.30",
        "instanceId":record["instanceId"],"startedAt":record["startedAt"]});
    let (lanes_tx, lanes) = mpsc::channel();
    thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(socket) = socket else { return };
            let (identity, lanes) = (identity.clone(), lanes_tx.clone());
            thread::spawn(move || serve(socket, &identity, &lanes));
        }
    });
    Daemon {
        _dir: dir,
        source: CatalogSource::Local(path),
        lanes,
    }
}

/// One connection: identity proofs, the capabilities request, or a lane.
fn serve(mut socket: TcpStream, identity: &Value, lanes: &mpsc::Sender<Peer>) {
    socket.set_read_timeout(Some(WAIT)).unwrap();
    while let Some(head) = read_head(&mut socket) {
        let text = String::from_utf8(head.clone()).unwrap();
        let line = text.lines().next().unwrap_or_default().to_owned();
        let lower = text.to_ascii_lowercase();
        if line.starts_with("GET /identity ") {
            respond(&mut socket, identity, false);
        } else if line.starts_with("POST /api/v2/capabilities?chatLane=1 ") {
            let length = lower
                .lines()
                .find_map(|l| l.strip_prefix("content-length: "))
                .map_or(0, |n| n.trim().parse::<usize>().unwrap());
            let mut body = vec![0; length];
            socket.read_exact(&mut body).unwrap();
            let offer = json!({"status":"ok","daemon":{},"capabilities":{"chatLane":
                {"version":1,"path":"/api/v2/chat","features":["subscribe","commands"]}}});
            respond(&mut socket, &offer, true);
            return;
        } else if line.starts_with("GET /api/v2/chat ") {
            lane(socket, head, lanes);
            return;
        } else {
            return;
        }
    }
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

/// Upgrades, takes hello, sends ready, then passes frames both ways until
/// the test drops the socket or the app closes the lane.
// tungstenite requires its fixed HTTP ErrorResponse callback type.
#[allow(clippy::result_large_err)]
fn lane(socket: TcpStream, head: Vec<u8>, lanes: &mpsc::Sender<Peer>) {
    let replay = Replay {
        head: Cursor::new(head),
        socket: socket.try_clone().unwrap(),
    };
    let mut ws = tungstenite::accept_hdr(
        replay,
        |request: &server::Request, mut response: server::Response| {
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
    let Ok(Message::Text(hello)) = ws.read() else {
        panic!("the lane began with no hello");
    };
    assert_eq!(
        serde_json::from_str::<Value>(&hello).unwrap(),
        json!({"type":"hello","version":1})
    );
    let ready = json!({"type":"ready","version":1,"features":["subscribe","commands"]});
    ws.send(Message::Text(ready.to_string().into())).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_millis(5)))
        .unwrap();
    let (from_app_tx, from_app) = mpsc::channel();
    let (to_app, to_app_rx) = mpsc::channel();
    if lanes.send(Peer { from_app, to_app }).is_err() {
        return;
    }
    loop {
        loop {
            match to_app_rx.try_recv() {
                Ok(Out::Send(frame)) => {
                    if ws.send(Message::Text(frame.to_string().into())).is_err() {
                        return;
                    }
                }
                Ok(Out::Drop) | Err(mpsc::TryRecvError::Disconnected) => {
                    let _ = socket.shutdown(Shutdown::Both);
                    return;
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        match ws.read() {
            Ok(Message::Text(text)) => {
                let _ = from_app_tx.send(serde_json::from_str(&text).unwrap());
            }
            Ok(Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
    }
}

/// The app's lanes: the real [`ChatLane`], as `spawn_chat_lane` makes it.
fn real_lanes() -> Spawn {
    Rc::new(|source, wake| {
        ChatLane::spawn(source, move || wake())
            .ok()
            .map(|lane| Box::new(lane) as Box<dyn Lane>)
    })
}

/// What a pane shows before its chat's store has anything.
fn opening() -> crate::chat_kit::model::ViewModel {
    super::opening()
}

/// The window's root, caching the pane as the app's root caches the window.
struct Host {
    pane: Entity<ChatPane>,
}
impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(
            div().w(px(700.)).h_full().child(
                self.pane
                    .clone()
                    .cached(StyleRefinement::default().size_full()),
            ),
        )
    }
}

/// A window showing one chat pane.
fn window(cx: &mut TestAppContext) -> (Entity<ChatPane>, &mut VisualTestContext) {
    cx.update(|cx| {
        cx.set_reduce_motion(true);
        // As the kit's `install_theme` does: the composer's field reads it.
        let theme = crate::tmux_snapshot::design::palette(&crate::config::Theme::default());
        cx.set_global(theme);
    });
    let (host, cx) = cx.add_window_view(|_, cx| Host {
        pane: cx.new(|cx| ChatPane::new(opening(), cx)),
    });
    let pane = cx.update(|_, cx| host.read(cx).pane.clone());
    cx.simulate_resize(size(px(900.), px(800.)));
    settle(cx);
    (pane, cx)
}

fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
    }
}

/// The window's chats, on lanes to the fake daemon.
struct Chats {
    conn: Conn,
    source: CatalogSource,
}
impl Chats {
    fn new(daemon: &Daemon) -> Self {
        Self {
            conn: Conn::new(real_lanes()),
            source: daemon.source.clone(),
        }
    }
    /// One tick of the window's UI task: `sync`, then `pump`.
    fn tick(&mut self, cx: &mut gpui::App) {
        self.conn.sync(
            Some(self.source.clone()),
            Machine::this_mac(),
            Arc::new(|| {}),
        );
        self.conn.pump(cx);
    }
    /// Ticks, drawing each frame, until `probe` says yes.
    fn until<T>(
        &mut self,
        cx: &mut VisualTestContext,
        what: &str,
        mut probe: impl FnMut(&Conn, &mut gpui::App) -> Option<T>,
    ) -> T {
        let deadline = Instant::now() + WAIT;
        loop {
            let found = cx.update(|window, cx| {
                self.tick(cx);
                window.draw(cx).clear(cx);
                probe(&self.conn, cx)
            });
            if let Some(found) = found {
                return found;
            }
            assert!(Instant::now() < deadline, "the pane waited for {what}");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn subscribe(chat: &str, after: Value) -> Value {
    json!({"type":"subscribe","chatId":chat,"afterSeq":after})
}

/// The last row's Markdown, when it is an assistant's.
fn last_assistant(pane: &ChatPane) -> Option<&str> {
    match pane.view_model().items.last()? {
        Item::Assistant { markdown, .. } => Some(markdown),
        _ => None,
    }
}

fn row_renders(pane: &Entity<ChatPane>, cx: &mut VisualTestContext) -> Vec<usize> {
    cx.update(|_, cx| {
        pane.read(cx)
            .rows()
            .iter()
            .map(|row| row.read(cx).renders)
            .collect()
    })
}

/// A followed chat subscribes on a new lane and shows its snapshot.
#[gpui::test]
fn a_followed_chat_shows_its_snapshot(cx: &mut TestAppContext) {
    let daemon = daemon();
    let (pane, cx) = window(cx);
    let mut chats = Chats::new(&daemon);
    chats.conn.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    let peer = chats.until(cx, "the lane", |_, _| daemon.lanes.try_recv().ok());
    assert_eq!(
        peer.recv("the subscribe"),
        subscribe("chat_recorded", Value::Null)
    );
    peer.send(&recorded()["fresh"][1]);
    chats.until(cx, "the snapshot", |_, cx| {
        let vm = pane.read(cx).view_model();
        (vm.link == Link::Live && !vm.items.is_empty()).then_some(())
    });
    let vm = cx.update(|_, cx| pane.read(cx).view_model().clone());
    let text = |want: &str| {
        vm.items.iter().any(|item| match item {
            Item::User { text, .. } => text == want,
            Item::Assistant { markdown, .. } => markdown == want,
            _ => false,
        })
    };
    assert!(text("stream please"), "{:?}", vm.items);
    assert!(text("Hello world"), "{:?}", vm.items);
    assert!(text("answer selected:allow"), "{:?}", vm.items);
    assert_eq!(vm.title.as_deref(), Some("Agent title"));
    assert_eq!(chats.conn.lane_state(), Some(LaneState::Live));
}

/// A streamed token goes to the assistant's row, and no other row renders.
#[gpui::test]
fn a_streamed_token_renders_only_its_row(cx: &mut TestAppContext) {
    let daemon = daemon();
    let (pane, cx) = window(cx);
    let mut chats = Chats::new(&daemon);
    chats.conn.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    let peer = chats.until(cx, "the lane", |_, _| daemon.lanes.try_recv().ok());
    peer.recv("the subscribe");
    peer.send_all(&follow_until(8));
    chats.until(cx, "the first token", |_, cx| {
        let pane = pane.read(cx);
        (last_assistant(pane) == Some("Hel")).then_some(())
    });
    settle(cx);
    let live = cx.update(|_, cx| pane.read(cx).rows().len() - 1);
    for (seq, shows) in [(9, "Hello "), (10, "Hello world")] {
        let before = row_renders(&pane, cx);
        let pane_before = cx.update(|_, cx| pane.read(cx).renders);
        let models_before = cx.update(|_, cx| pane.read(cx).view_models);
        peer.send(&event(seq));
        chats.until(cx, shows, |_, cx| {
            let pane = pane.read(cx);
            (last_assistant(pane) == Some(shows)).then_some(())
        });
        settle(cx);
        let after = row_renders(&pane, cx);
        let delta: Vec<usize> = before.iter().zip(&after).map(|(b, a)| a - b).collect();
        let mut expected = vec![0; after.len()];
        expected[live] = 1;
        assert_eq!(delta, expected, "rows rendered for seq {seq}");
        let pane_renders = cx.update(|_, cx| pane.read(cx).renders) - pane_before;
        assert_eq!(pane_renders, 1, "pane renders for seq {seq}");
        // The token went to its row as text: the pane took no new model.
        let models = cx.update(|_, cx| pane.read(cx).view_models) - models_before;
        assert_eq!(models, 0, "view models for seq {seq}");
        let vm = cx.update(|_, cx| pane.read(cx).view_model().clone());
        assert!(matches!(
            vm.items.last(),
            Some(Item::Assistant {
                streaming: true,
                ..
            })
        ));
    }
}

/// Each event of the pane goes out as its command.
#[gpui::test]
fn the_panes_events_go_out_as_commands(cx: &mut TestAppContext) {
    let daemon = daemon();
    let (pane, cx) = window(cx);
    let mut chats = Chats::new(&daemon);
    chats.conn.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    let peer = chats.until(cx, "the lane", |_, _| daemon.lanes.try_recv().ok());
    peer.recv("the subscribe");
    // seq 20 asks permission p1; seq 21 waits on it.
    peer.send_all(&follow_until(21));
    chats.until(cx, "the permission", |_, cx| {
        pane.read(cx).view_model().answers_shown().then_some(())
    });
    let command = |chats: &mut Chats, event: Event| {
        chats.conn.handle(&chat_id(), &event);
        let frame = peer.recv(&format!("the command for {event:?}"));
        assert_eq!(frame["type"], "command", "{frame}");
        assert_eq!(frame["chatId"], "chat_recorded", "{frame}");
        assert!(frame["requestId"].is_string(), "{frame}");
        frame["command"].clone()
    };
    let send = Event::Send {
        text: "hi there".into(),
        images: Vec::new(),
        kind: SendKind::Prompt,
    };
    let prompt = command(&mut chats, send);
    assert_eq!(prompt["type"], "prompt");
    assert_eq!(prompt["text"], "hi there");
    assert!(prompt["clientMsgId"].is_string(), "{prompt}");
    assert_eq!(command(&mut chats, Event::Stop), json!({"type":"cancel"}));
    assert_eq!(
        command(&mut chats, Event::Answer(request(1), Answer::Allow)),
        json!({"type":"answer","key":"p1","optionId":"allow"})
    );
    assert_eq!(
        command(&mut chats, Event::Answer(request(1), Answer::Deny)),
        json!({"type":"answer","key":"p1","optionId":"reject"})
    );
    assert_eq!(command(&mut chats, Event::Resume), json!({"type":"resume"}));
    // A message of blanks has nothing to send.
    chats.conn.handle(
        &chat_id(),
        &Event::Send {
            text: "  ".into(),
            images: Vec::new(),
            kind: SendKind::Prompt,
        },
    );
    peer.quiet("a blank message sends nothing");
    // Nor has an answer to a request that is not the one waiting.
    chats
        .conn
        .handle(&chat_id(), &Event::Answer(request(2), Answer::Allow));
    peer.quiet("an answer to another request sends nothing");
}

fn request(number: u64) -> Asked {
    Asked {
        chat: chat_id().as_str().to_owned(),
        number,
    }
}

/// The lane drops: the pane says the machine is away and hides the answers.
/// The lane comes back after its 2 s wait, resubscribes from the last seq,
/// and the catch-up makes the chat live again. A permission the catch-up
/// settles is not answered in between.
#[gpui::test]
fn a_dropped_lane_comes_back_from_the_last_seq(cx: &mut TestAppContext) {
    let started = Instant::now();
    let daemon = daemon();
    let (pane, cx) = window(cx);
    let mut chats = Chats::new(&daemon);
    chats.conn.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    let first = chats.until(cx, "the lane", |_, _| daemon.lanes.try_recv().ok());
    first.recv("the subscribe");
    first.send_all(&follow_until(21));
    chats.until(cx, "the permission", |_, cx| {
        pane.read(cx).view_model().answers_shown().then_some(())
    });
    first.drop_socket();
    chats.until(cx, "the machine away", |_, cx| {
        matches!(pane.read(cx).view_model().link, Link::Away { .. }).then_some(())
    });
    let vm = cx.update(|_, cx| pane.read(cx).view_model().clone());
    assert!(vm.permission.is_some(), "the last known permission stays");
    assert!(!vm.answers_shown(), "answers show while away");
    // The lane's first wait is 2 s.
    let second = daemon.lane(Duration::from_secs(10), "the lane again");
    assert_eq!(
        second.recv("the resubscribe"),
        subscribe("chat_recorded", json!(21))
    );
    // Live lane, chat not caught up: an answer must not go out.
    chats.until(cx, "the lane live again", |conn, _| {
        (conn.lane_state() == Some(LaneState::Live)).then_some(())
    });
    chats.until(cx, "the pane opening", |_, cx| {
        (pane.read(cx).view_model().link == Link::Opening).then_some(())
    });
    assert!(cx.update(|_, cx| !pane.read(cx).view_model().answers_shown()));
    chats
        .conn
        .handle(&chat_id(), &Event::Answer(request(1), Answer::Allow));
    chats.conn.handle(&chat_id(), &Event::Stop);
    assert_eq!(
        second.recv("the cancel")["command"],
        json!({"type":"cancel"}),
        "a stale answer went out before the cancel"
    );
    second.send(&catchup_after(21));
    chats.until(cx, "the catch-up", |_, cx| {
        let vm = pane.read(cx).view_model();
        (vm.link == Link::Live && vm.title.as_deref() == Some("Agent title")).then_some(())
    });
    let vm = cx.update(|_, cx| pane.read(cx).view_model().clone());
    assert!(vm.permission.is_none(), "the catch-up answered p1");
    assert!(
        vm.items.iter().any(|item| matches!(item,
            Item::Assistant { markdown, .. } if markdown == "answer selected:allow")),
        "{:?}",
        vm.items
    );
    eprintln!("reconnect test took {:?}", started.elapsed());
}

/// A pane that goes away stops following its chat: the lane, still live for
/// the other pane, unsubscribes it.
#[gpui::test]
fn a_dropped_pane_unsubscribes_its_chat(cx: &mut TestAppContext) {
    let daemon = daemon();
    let (pane, cx) = window(cx);
    let other = cx.update(|_, cx| cx.new(|cx| ChatPane::new(opening(), cx)));
    let mut chats = Chats::new(&daemon);
    chats.conn.follow(chat_id(), ChatHarness::ClaudeCode, &pane);
    let gone = ChatId::try_from("chat_gone".to_owned()).unwrap();
    chats.conn.follow(gone, ChatHarness::ClaudeCode, &other);
    let peer = chats.until(cx, "the lane", |_, _| daemon.lanes.try_recv().ok());
    let mut subscribed: VecDeque<Value> = (0..2).map(|_| peer.recv("a subscribe")).collect();
    subscribed
        .make_contiguous()
        .sort_by_key(|f| f["chatId"].to_string());
    assert_eq!(
        Vec::from(subscribed),
        vec![
            subscribe("chat_gone", Value::Null),
            subscribe("chat_recorded", Value::Null)
        ]
    );
    peer.send(&recorded()["fresh"][1]);
    peer.send(&snapshot_for("chat_gone"));
    chats.until(cx, "both chats live", |_, cx| {
        let live = |p: &Entity<ChatPane>| {
            let vm = p.read(cx).view_model();
            vm.link == Link::Live && !vm.items.is_empty()
        };
        (live(&pane) && live(&other)).then_some(())
    });
    drop(other);
    chats.until(cx, "one follow", |conn, _| {
        (conn.follows() == 1).then_some(())
    });
    assert_eq!(
        peer.recv("the unsubscribe"),
        json!({"type":"unsubscribe","chatId":"chat_gone"})
    );
    assert_eq!(chats.conn.lane_state(), Some(LaneState::Live));
}
