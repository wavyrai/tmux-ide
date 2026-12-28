//! #1081: a Home whose Mac runs no tmux server, with the window in front, in
//! the background, and going from one to the other.
use super::*;
use herdr_client::tmux_daemon::{CatalogAction, Error as DaemonError, LocalSessionProof};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

const SERVER: &str = "tmux-server.0123456789abcdef0123456789abcdef";
const GENERATION: &str = "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d";
/// A daemon that lists no tmux server, until `online`: a private record and
/// a loopback listener. Anything it does not know gets a 500.
struct Daemon {
    dir: tempfile::TempDir,
    /// What was asked of it that is not a read.
    writes: Arc<AtomicU64>,
    /// How often its servers were listed.
    lists: Arc<AtomicU64>,
    /// The sessions on its tmux server; without one there is no server.
    online: Arc<AtomicU64>,
}
impl Daemon {
    fn start() -> Self {
        Self::of_version(false)
    }
    /// `acknowledges`: also without a tmux server, as after 2.9.33 (#1085).
    fn of_version(acknowledges: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let identity = serde_json::json!({
            "protocolVersion": 4,
            "productVersion": "2.9.12",
            "instanceId": "d9c81ebd-5785-45a3-9206-a2aa497d68fc",
            "startedAt": "2026-11-25T12:00:00Z",
        });
        let mut record = identity.clone();
        record["pid"] = std::process::id().into();
        record["port"] = port.into();
        record["bindHostname"] = "127.0.0.1".into();
        record["authToken"] = "fixture-token".into();
        let mut proof = identity.clone();
        proof["ok"] = true.into();
        proof["pid"] = std::process::id().into();
        let machines = serde_json::json!({
            "daemon": identity,
            "registry": {"version": 1, "machines": []},
        });
        let (writes, lists) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let online = Arc::new(AtomicU64::new(0));
        let (wrote, listed, there) = (writes.clone(), lists.clone(), online.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            while Instant::now() < deadline {
                let Ok((socket, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                let (identity, proof, machines) =
                    (identity.clone(), proof.to_string(), machines.to_string());
                let (wrote, listed, there) = (wrote.clone(), listed.clone(), there.clone());
                std::thread::spawn(move || {
                    connection(socket, &identity, &there, acknowledges, |method, path| {
                        if method != "GET" {
                            wrote.fetch_add(1, Ordering::SeqCst);
                        }
                        Some(match path {
                            "/identity" => proof.clone(),
                            "/api/v1/tmux-servers" => {
                                listed.fetch_add(1, Ordering::SeqCst);
                                let (state, generation) = if there.load(Ordering::SeqCst) > 0 {
                                    ("online", Some(GENERATION))
                                } else {
                                    ("offline", None)
                                };
                                serde_json::json!({"version": 1, "servers": [{
                                    "state": state, "label": "default",
                                    "serverId": SERVER, "generation": generation,
                                }]})
                                .to_string()
                            }
                            "/api/resources/saved-machines" => machines.clone(),
                            path if path.contains("/sessions?") => serde_json::json!({
                                "version": 1,
                                "server": {"serverId": SERVER, "generation": GENERATION},
                                "sessions": (0..there.load(Ordering::SeqCst))
                                    .map(|n| serde_json::json!({
                                        "liveSessionId": format!("live-session.{n:020}"),
                                        "sessionName": format!("elsewhere-{n}"),
                                        "workspaceName": null, "paneCount": 1,
                                    }))
                                    .collect::<Vec<_>>(),
                            })
                            .to_string(),
                            _ => return None,
                        })
                    });
                });
            }
        });
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(dir.path().join("daemon.json"))
            .unwrap();
        file.write_all(record.to_string().as_bytes()).unwrap();
        Self {
            dir,
            writes,
            lists,
            online,
        }
    }
    fn record(&self) -> PathBuf {
        self.dir.path().join("daemon.json")
    }
}
/// One connection: requests answered by `answer`, or the events socket. A
/// real daemon without a tmux server says hello there and never acknowledges
/// what the app asked for (2.9.33), until one starts: then it says so first.
/// With one it does, and says when its sessions change.
fn connection(
    mut socket: TcpStream,
    identity: &serde_json::Value,
    online: &AtomicU64,
    acknowledges: bool,
    answer: impl Fn(&str, &str) -> Option<String>,
) {
    socket.set_nonblocking(false).unwrap();
    let wait = Some(Duration::from_secs(60));
    socket.set_read_timeout(wait).unwrap();
    loop {
        let mut start = [0; 8];
        if !matches!(socket.peek(&mut start), Ok(read) if read > 0) {
            return;
        }
        if start.starts_with(b"GET /ws/") {
            let Ok(mut events) = tungstenite::accept(socket) else {
                return;
            };
            let hello = serde_json::json!({"type": "hello", "daemon": identity, "sessions": [], "eventSequence": 0});
            let _ = events.send(tungstenite::Message::Text(hello.to_string().into()));
            let mut known = online.load(Ordering::SeqCst);
            let _ = events.read();
            let acknowledge = |events: &mut tungstenite::WebSocket<TcpStream>, sequence: u64| {
                let ack = serde_json::json!({"type": "resource.interests-ack", "interestRevision": 1, "sequence": sequence, "unavailableInterests": []});
                let _ = events.send(tungstenite::Message::Text(ack.to_string().into()));
            };
            let mut acknowledged = acknowledges || known > 0;
            if acknowledged {
                acknowledge(&mut events, 0);
            }
            let mut sequence = 0;
            let end = Instant::now() + Duration::from_secs(60);
            while Instant::now() < end {
                let now = online.load(Ordering::SeqCst);
                if std::mem::replace(&mut known, now) != now {
                    sequence += 1;
                    let change = serde_json::json!({"type": "resource.changed", "sequence": sequence, "resource": "fleet-catalog", "workspaceName": null, "revision": sequence, "causeOperationId": null});
                    let _ = events.send(tungstenite::Message::Text(change.to_string().into()));
                    if !std::mem::replace(&mut acknowledged, true) {
                        acknowledge(&mut events, sequence);
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            return;
        }
        let mut head = Vec::new();
        let mut byte = [0];
        while !head.ends_with(b"\r\n\r\n") && socket.read_exact(&mut byte).is_ok() {
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head);
        let mut words = head.split_whitespace();
        let method = words.next().unwrap_or_default();
        let path = words.next().unwrap_or_default();
        let (status, body) = match answer(method, path) {
            Some(body) => ("200 OK", body),
            None => ("500 Internal Server Error", String::new()),
        };
        // The events socket proves its daemon on the connection it upgrades.
        let keep = path == "/identity";
        let _ = write!(
            socket,
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n{body}",
            body.len(),
            if keep { "keep-alive" } else { "close" }
        );
        if !keep {
            return;
        }
    }
}
/// The daemon's answer to the question.
pub(super) fn proof() -> LocalSessionProof {
    let daemon = Daemon::start();
    let mut worker = CatalogWorker::spawn(daemon.record()).unwrap();
    worker.submit(CatalogAction::ProveLocalSession).unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match worker.poll().unwrap() {
            Some(Ok(CatalogResult::LocalSessionProof(proof))) => return proof,
            Some(_) => panic!("the daemon refused the question"),
            None => assert!(Instant::now() < deadline, "the question was never answered"),
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}
/// This Mac's daemon answers and lists no tmux server.
fn no_servers(local: &mut Local) {
    let (_, mut catalog) = created();
    catalog.servers.clear();
    catalog.sessions.clear();
    local.home_recovered();
    local.receive_catalog(catalog, true).unwrap();
}
fn presence(local: &mut Local, active: bool) {
    let revision = local.presence_revision + 1;
    local
        .command(Command::Presence { active, revision })
        .unwrap();
}
/// What the actor does each turn while Home waits.
fn ticks(local: &mut Local) {
    local.home_recovery_tick().unwrap();
    local.quiet_tick().unwrap();
}
/// Completes the registry read that follows a Home that went live.
fn registry_read(local: &mut Local) {
    if matches!(local.stage, Some(Stage::Machines { change: None })) {
        local.stage = None;
        local
            .registry_received(herdr_client::tmux_daemon::SavedMachineRegistry {
                version: 1,
                machines: Vec::new(),
            })
            .unwrap();
    }
}
/// Runs the turns until Home does something by itself.
#[track_caller]
fn next_stage(local: &mut Local, events: &mpsc::Receiver<Incoming>) -> Stage {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        registry_read(local);
        events.try_iter().for_each(drop);
        ticks(local);
        if let Some(stage) = local.stage.take() {
            return stage;
        }
        assert!(
            local.home_recovery_wait().is_some() && Instant::now() < deadline,
            "nothing tries again: {}",
            local.state.status
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}
#[track_caller]
fn asks(local: &mut Local, events: &mpsc::Receiver<Incoming>) {
    assert!(matches!(next_stage(local, events), Stage::LocalProve));
}
/// The statuses the setup guide shows for the last publication.
fn guide(events: &mpsc::Receiver<Incoming>) -> Vec<String> {
    let mut last = None;
    for event in events.try_iter() {
        if let Incoming::Catalog(state) = event {
            last = Some(*state);
        }
    }
    let stage = crate::tmux_snapshot::welcome::stage(&last.unwrap(), true);
    crate::tmux_snapshot::welcome::lines(stage, None, None)
        .into_iter()
        .map(|line| line.status)
        .collect()
}

/// #1081: a window opened in the background stopped on "No online tmux
/// servers", and the setup guide on "Checking…", until it was in front.
#[test]
fn a_window_opened_in_the_background_is_live_and_asks_when_it_is_in_front() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    local.foreground = false;
    no_servers(&mut local);
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert_eq!(guide(&events), ["Installed", "Running"]);
    registry_read(&mut local);
    // In the background it neither asks nor offers, however long it waits.
    std::thread::sleep(Duration::from_millis(1300));
    ticks(&mut local);
    assert!(local.stage.is_none());
    assert!(local.home_recovery_wait().is_none());
    assert!(local.state.local_session_create.is_none());
    presence(&mut local, true);
    asks(&mut local, &events);
    assert_eq!(local.state.home_phase, HomePhase::Live);
}

/// #1081: a window that lost focus after Home offered a first session became
/// unavailable, and nothing tried again, not even back in front.
#[test]
fn focus_lost_after_the_offer_keeps_home_live_and_the_offer_comes_back() {
    let (mut local, events) = fixture();
    let proof = proof();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    local.stage = None;
    local.local_creation_proved(proof.clone()).unwrap();
    registry_read(&mut local);
    let action = local.state.local_session_create.clone().unwrap().action;
    presence(&mut local, false);
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert!(local.state.local_session_create.is_none());
    // The old offer is gone, in the background and back in front.
    for active in [false, true] {
        presence(&mut local, active);
        local.create_local_session(0, action.clone()).unwrap();
        assert!(local.stage.is_none(), "an old offer created a session");
    }
    asks(&mut local, &events);
    local.local_creation_proved(proof).unwrap();
    assert!(local.state.local_session_create.is_some());
}

/// The answer to a question that arrives after the window left the front
/// offers nothing, and is asked again.
#[test]
fn an_answer_that_comes_in_the_background_offers_nothing() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    local.stage = None;
    local.foreground = false;
    local.local_creation_proved(proof()).unwrap();
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert!(local.state.local_session_create.is_none());
    registry_read(&mut local);
    presence(&mut local, true);
    asks(&mut local, &events);
}

/// A creation whose outcome is not known must not be offered a second time:
/// the question is not asked, not even one that waited.
#[test]
fn an_unconfirmed_creation_is_not_followed_by_another_question() {
    let (mut local, _events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    local.foreground = false;
    no_servers(&mut local);
    registry_read(&mut local);
    local.foreground = true;
    assert_eq!(local.local_question_wait(), Some(Duration::ZERO));
    local.uncertain_create = Some(uuid::Uuid::new_v4());
    assert!(local.local_question_wait().is_none());
    local.local_question_tick();
    assert!(local.stage.is_none());
}

/// Even with an offer it still holds, a window in the background creates
/// nothing.
#[test]
fn only_the_window_in_front_creates_a_session() {
    for foreground in [false, true] {
        let (mut local, _events) = fixture();
        local.local_creation_proved(proof()).unwrap();
        let action = local.state.local_session_create.clone().unwrap().action;
        local.foreground = foreground;
        local.create_local_session(0, action).unwrap();
        let creates = matches!(local.stage, Some(Stage::LocalCreate { .. }));
        assert_eq!(creates, foreground);
    }
}

/// A click while something else runs is kept until that is done, and one that
/// nothing comes of is answered: the window says "Creating…" until then.
#[test]
fn a_click_on_the_first_session_is_never_lost() {
    let offer = |events: &mpsc::Receiver<Incoming>| {
        (events.try_iter())
            .filter_map(|event| match event {
                Incoming::Catalog(state) => Some(state.local_session_create.map(|c| c.action)),
                _ => None,
            })
            .last()
            .flatten()
    };
    let (mut local, events) = fixture();
    local.local_creation_proved(proof()).unwrap();
    let action = offer(&events).unwrap();
    local.stage = Some(Stage::Preferences { change: None });
    local.create_local_session(0, action.clone()).unwrap();
    local.first_click_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::Preferences { .. })));
    local.stage = None;
    local.first_click_tick().unwrap();
    assert!(matches!(local.stage, Some(Stage::LocalCreate { .. })));

    let (mut local, events) = fixture();
    local.local_creation_proved(proof()).unwrap();
    let action = offer(&events).unwrap();
    local.foreground = false;
    local.create_local_session(0, action.clone()).unwrap();
    assert!(offer(&events).is_some_and(|now| now != action), "no answer");
}

/// A window that comes back does not wait out a failed question.
#[test]
fn coming_back_asks_a_failed_question_at_once() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    for _ in 0..3 {
        local.stage = None;
        local
            .local_creation_failed(Stage::LocalProve, DaemonError::OwnerExited)
            .unwrap();
        registry_read(&mut local);
        no_servers(&mut local);
        events.try_iter().for_each(drop);
    }
    assert!(local.home_recovery_wait().unwrap() > Duration::from_secs(1));
    presence(&mut local, false);
    presence(&mut local, true);
    assert_eq!(local.home_recovery_wait(), Some(Duration::ZERO));
    asks(&mut local, &events);
}

/// The saved machines could not be read: the offer ends, Home stays live.
#[test]
fn an_offer_that_ends_with_a_failed_registry_read_comes_back() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    local.stage = None;
    local.local_creation_proved(proof()).unwrap();
    let stage = local.stage.take().unwrap();
    assert!(matches!(stage, Stage::Machines { change: None }));
    local
        .registry_stage_failed(&stage, DaemonError::OwnerExited)
        .unwrap();
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert!(local.state.local_session_create.is_none());
    asks(&mut local, &events);
}

/// A Home that stopped on a fault keeps its reason when focus is lost.
#[test]
fn focus_lost_keeps_the_reason_of_a_stopped_home() {
    let (mut local, _events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    local.stage = None;
    local.local_creation_proved(proof()).unwrap();
    registry_read(&mut local);
    local
        .home_catalog_failed(DaemonError::Incompatible(3))
        .unwrap();
    let reason = local.state.status.clone();
    presence(&mut local, false);
    presence(&mut local, true);
    assert_eq!(local.state.status, reason);
    ticks(&mut local);
    assert!(local.stage.is_none(), "a stopped Home asked a question");
}

#[test]
fn a_failed_question_is_asked_again_with_a_growing_wait() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    let mut waits = Vec::new();
    for _ in 0..3 {
        assert!(matches!(local.stage.take(), Some(Stage::LocalProve)));
        local
            .local_creation_failed(Stage::LocalProve, DaemonError::OwnerExited)
            .unwrap();
        // The list is read again, and answers as before.
        assert!(matches!(next_stage(&mut local, &events), Stage::Servers));
        no_servers(&mut local);
        let asked = Instant::now();
        if local.stage.is_none() {
            local.stage = Some(next_stage(&mut local, &events));
        }
        waits.push(asked.elapsed());
    }
    // The third wait is two seconds at least; one that never grows, one
    // second at most.
    assert!(waits[2] > Duration::from_millis(1500), "{waits:?}");
}

/// A Home that reconnects for another reason still asks: only the question's
/// own answer says whether the daemon is there. A failure adds no second
/// retry to the one under way.
#[test]
fn a_home_that_reconnects_still_asks_when_the_window_is_back() {
    let (mut local, _events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    local.foreground = false;
    no_servers(&mut local);
    registry_read(&mut local);
    local
        .home_catalog_failed(DaemonError::RequestStatus(500))
        .unwrap();
    let wait = local.home.wait(Instant::now() + Duration::from_secs(9));
    assert_eq!(wait, Some(Duration::ZERO));
    presence(&mut local, true);
    local.local_question_tick();
    assert!(matches!(local.stage.take(), Some(Stage::LocalProve)));
    let before = local.home.wait(Instant::now()).unwrap();
    local
        .local_creation_failed(Stage::LocalProve, DaemonError::OwnerExited)
        .unwrap();
    assert!(local.home.wait(Instant::now()).unwrap() <= before);
    assert!(local.local_question_wait().is_some());
}

/// A server came online between the list and the question: the list is read
/// again at once.
#[test]
fn a_question_that_finds_a_server_reads_the_list_again() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    no_servers(&mut local);
    let stage = local.stage.take().unwrap();
    local
        .local_creation_failed(stage, DaemonError::ServerChanged)
        .unwrap();
    assert!(matches!(next_stage(&mut local, &events), Stage::Servers));
}

#[test]
fn focus_loss_cancels_pending_proof_without_claiming_creation() {
    let (mut local, events) = fixture();
    local.state.home_phase = HomePhase::Loading;
    local.stage = Some(Stage::LocalProve);
    local.submitted = true;
    presence(&mut local, false);
    assert!(!matches!(local.stage, Some(Stage::LocalProve)));
    assert!(!local.submitted);
    assert!(local.uncertain_create.is_none());
    assert_eq!(local.state.home_phase, HomePhase::Live);
    registry_read(&mut local);
    presence(&mut local, true);
    asks(&mut local, &events);
}

/// Focus lost while a session is being created: it may exist, so the list is
/// read again by itself, and nothing is created a second time.
#[test]
fn focus_lost_during_a_creation_reads_the_list_again() {
    let (mut local, events) = fixture();
    let (receipt, catalog) = created();
    let proof = proof();
    let operation = uuid::Uuid::parse_str(&receipt.operation_id).unwrap();
    local.state.home_phase = HomePhase::Loading;
    local.stage = Some(Stage::LocalCatalog { proof, receipt });
    presence(&mut local, false);
    assert_eq!(local.uncertain_create, Some(operation));
    assert!(matches!(next_stage(&mut local, &events), Stage::Servers));
    // The list has the session: nothing is uncertain any more (#1084).
    local.receive_catalog(catalog, true).unwrap();
    assert!(local.uncertain_create.is_none());
}

/// #1081: the guide said "Checking…" for every Home that was not live.
#[test]
fn the_guide_of_a_stopped_home_says_what_this_macs_service_did() {
    // It never answered.
    let (mut local, events) = fixture();
    local
        .stage_failed(Stage::Servers, &DaemonError::OwnerExited)
        .unwrap();
    assert_eq!(guide(&events), ["Not checked", "Not answering"]);
    // It answers, but its tmux server does not.
    local.stage = Some(Stage::Servers);
    local
        .stage_failed(Stage::Servers, &DaemonError::RequestStatus(503))
        .unwrap();
    assert_eq!(guide(&events), ["Installed", "Running"]);
    // It refuses the list, at first and on a later quiet try.
    let (mut local, events) = fixture();
    local
        .stage_failed(Stage::Servers, &DaemonError::RequestStatus(500))
        .unwrap();
    assert_eq!(guide(&events), ["Installed", "Running"]);
    local.quiet_failed(&DaemonError::OwnerExited).unwrap();
    assert_eq!(guide(&events), ["Not checked", "Not answering"]);
    local
        .quiet_failed(&DaemonError::RequestStatus(500))
        .unwrap();
    assert_eq!(guide(&events), ["Installed", "Running"]);
    // It answers with something else than a list.
    let (mut local, events) = fixture();
    local
        .stage_failed(Stage::Servers, &DaemonError::ResourceFormat)
        .unwrap();
    assert_eq!(guide(&events), ["Installed", "Running"]);
    // Home shows another machine, which has no server; this Mac's service
    // gave the list of machines.
    let (mut local, events) = fixture();
    local
        .registry_received(herdr_client::tmux_daemon::SavedMachineRegistry {
            version: 1,
            machines: Vec::new(),
        })
        .unwrap();
    local.machine_id = "remote".into();
    no_servers(&mut local);
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert_eq!(guide(&events), ["Installed", "Running"]);
}

/// The window's actor on a daemon, as the app runs it.
struct Window {
    bridge: Bridge,
    revision: u64,
}
impl Window {
    fn focus(&mut self, active: bool) {
        self.revision += 1;
        let revision = self.revision;
        let focus = Command::Presence { active, revision };
        self.bridge.commands.send(focus).unwrap();
    }
    /// The next publication `wanted` accepts since the last change of focus.
    /// None on the way may say that Home reconnects.
    #[track_caller]
    fn until(&self, what: &str, seconds: u64, wanted: impl Fn(&State) -> bool) -> State {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        let mut last = String::new();
        loop {
            if let Some(state) = self.bridge.mailbox.lock().unwrap().take() {
                let state = state.unwrap();
                last = format!("{:?} {}", state.home_phase, state.status);
                assert!(state.reconnect_attempt.is_none(), "{what}: {last}");
                if state.presence_revision == self.revision && wanted(&state) {
                    return state;
                }
            }
            assert!(Instant::now() < deadline, "never {what}: {last}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    /// Nothing changes for the worse in `seconds`.
    #[track_caller]
    fn stays(&self, seconds: u64) {
        let end = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < end {
            if let Some(state) = self.bridge.mailbox.lock().unwrap().take() {
                let state = state.unwrap();
                assert!(
                    state.home_phase == HomePhase::Live && state.reconnect_attempt.is_none(),
                    "{:?} {}",
                    state.home_phase,
                    state.status
                );
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
fn empty(state: &State) -> bool {
    state.home_phase == HomePhase::Live
        && state.sessions.is_empty()
        && state.local_session_create.is_none()
}
fn offered(state: &State) -> bool {
    state.home_phase == HomePhase::Live && state.local_session_create.is_some()
}
/// Opened in the background, then twice brought to the front and left for
/// longer than the events socket waits for its daemon; then two sessions are
/// started elsewhere while the window is in the background. The timed read
/// finds the first; the second comes by the events lane.
fn journey(record: PathBuf, start_elsewhere: impl Fn(usize)) {
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let mut window = Window {
        bridge,
        revision: 0,
    };
    window.focus(false);
    window.until("live in the background", 20, empty);
    for _ in 0..2 {
        window.focus(true);
        let offer = window.until("offered in front", 12, offered);
        window.stays(7);
        window.focus(false);
        window.until("live after focus was lost", 20, empty);
        // The offer the window had is not good any more.
        window
            .bridge
            .commands
            .send(Command::CreateLocalSession {
                request: offer.request,
                action: offer.local_session_create.unwrap().action,
            })
            .unwrap();
        window.stays(8);
    }
    window.focus(true);
    window.until("offered again", 12, offered);
    window.focus(false);
    window.until("live after focus was lost again", 20, empty);
    for count in 1..=2 {
        start_elsewhere(count);
        let started = Instant::now();
        window.until(&format!("session {count} started elsewhere"), 7, |state| {
            state.home_phase == HomePhase::Live && state.sessions.len() == count
        });
        eprintln!("{count} shown after {} ms", started.elapsed().as_millis());
        window.stays(8);
    }
    owner.shutdown().unwrap();
}
#[test]
fn a_window_that_comes_and_goes_offers_a_first_session_and_never_creates_one() {
    let daemon = Daemon::start();
    let (lists, online) = (daemon.lists.clone(), daemon.online.clone());
    journey(daemon.record(), move |count| {
        // At most one read every five seconds once the wait has grown, a few
        // before that, and one for each question.
        let read = lists.load(Ordering::SeqCst);
        assert!((5..=25).contains(&read), "{read} reads");
        online.store(count as u64, Ordering::SeqCst);
    });
    assert_eq!(daemon.writes.load(Ordering::SeqCst), 0);
}
/// A window that opens in the background and stays there hears of each new
/// session, whether or not a tmux server ran when it opened.
#[test]
fn a_window_that_stays_in_the_background_hears_of_every_session() {
    for before in [0, 1] {
        let daemon = Daemon::start();
        daemon.online.store(before, Ordering::SeqCst);
        let (bridge, owner) = start(daemon.record(), Default::default()).unwrap();
        let mut window = Window {
            bridge,
            revision: 0,
        };
        window.focus(false);
        for count in before..=before + 2 {
            daemon.online.store(count, Ordering::SeqCst);
            window.until(&format!("{count} sessions, {before} before"), 10, |state| {
                state.home_phase == HomePhase::Live && state.sessions.len() as u64 == count
            });
            // Long enough for whatever still runs to end.
            window.stays(2);
        }
        owner.shutdown().unwrap();
    }
}
/// #1095: another machine without a tmux server is connected and shows an
/// empty list, with nothing of this Mac offered for it. Its first session
/// appears by itself, by the events lane: the timed reads are far apart by
/// then. With a daemon that acknowledges the lane and with one that does not.
#[test]
fn another_machine_without_a_tmux_server_is_connected_and_shows_its_first_session() {
    for (acknowledges, active) in [(false, true), (true, true), (false, false)] {
        let daemon = Daemon::of_version(acknowledges);
        let (bridge, owner) = start_source(
            CatalogSource::Local(daemon.record()),
            None,
            "native-ssh".into(),
            "Build".into(),
            Default::default(),
        )
        .unwrap();
        let mut window = Window {
            bridge,
            revision: 0,
        };
        window.focus(active);
        let state = window.until("connected", 10, empty);
        assert_eq!(state.status, "No tmux sessions yet");
        let group = &state.fleet.as_ref().unwrap().groups[0];
        assert_eq!(group.state.label(), "Connected");
        // Past the wait for an acknowledgement and the first timed reads,
        // which are due after 5 and 15 s.
        window.stays(18);
        // A read lists the servers twice: at the start, when the lane settled,
        // and those two.
        let listed = daemon.lists.load(Ordering::SeqCst);
        assert!(listed <= 8, "listed {listed} times");
        for count in 1..=2 {
            daemon.online.store(count, Ordering::SeqCst);
            window.until(&format!("session {count}, {acknowledges}"), 4, |state| {
                state.home_phase == HomePhase::Live
                    && state.sessions.len() as u64 == count
                    && state.status == "Sessions ready"
            });
            window.stays(1);
        }
        assert_eq!(daemon.writes.load(Ordering::SeqCst), 0);
        owner.shutdown().unwrap();
    }
}
/// #1095: the connection to such a machine drops and comes back: its list is
/// still an empty one.
#[test]
fn another_machine_without_a_tmux_server_says_so_after_a_reconnect() {
    let (mut local, _events) = fixture();
    local.machine_id = "remote".into();
    no_servers(&mut local);
    local.stage = None;
    let lost = herdr_client::tmux_daemon::CatalogWatchError::Closed;
    local
        .home_catalog_failed(DaemonError::CatalogWatch(Box::new(lost)))
        .unwrap();
    assert!(local.home.active());
    assert_ne!(local.state.status, "No tmux sessions yet");
    local.home_resumed().unwrap();
    assert!(!local.home.active());
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert_eq!(local.state.status, "No tmux sessions yet");
}
/// #1095: a list that cannot be read is not an empty one.
#[test]
fn another_machine_whose_list_failed_is_not_shown_as_empty() {
    let (mut local, _events) = fixture();
    local.machine_id = "remote".into();
    local.state.home_phase = HomePhase::Loading;
    local
        .stage_failed(Stage::Servers, &DaemonError::RequestStatus(500))
        .unwrap();
    assert_ne!(local.state.home_phase, HomePhase::Live);
    assert_ne!(local.state.status, "No tmux sessions yet");
}
/// The same journey on a real daemon. Runs only on the private tmux server of its
/// harness (`native-home-requests-smoke.mjs`, SMOKE_TEST, SMOKE_NO_TMUX=1).
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_window_without_a_tmux_server_comes_and_goes() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    journey(record.into(), |count| {
        let name = format!("elsewhere-{count}");
        scratch_tmux(&["-f", "/dev/null", "new-session", "-d", "-s", &name]);
    });
}
/// The scratch server's own tmux, never the default one.
fn scratch_tmux(args: &[&str]) -> String {
    let socket = std::env::var("TMUX_IDE_TMUX_SOCKET_NAME").unwrap();
    assert!(!socket.is_empty() && socket != "default");
    let output = std::process::Command::new(std::env::var_os("TMUX_IDE_TMUX_BIN").unwrap())
        .args(["-L", &socket])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}");
    String::from_utf8(output.stdout).unwrap()
}

/// The daemon stops answering for a while on a Mac without a tmux server.
/// Afterwards sessions started elsewhere show up again, the second one by the
/// events lane: with every server online nothing reads the list by itself.
/// `SMOKE_NO_TMUX=1 SMOKE_TEST=live_events_are_back_after_the_daemon_paused node --import tsx apps/tmux-gpui/bridge/manual/native-home-requests-smoke.mjs`
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_events_are_back_after_the_daemon_paused() {
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let text = std::fs::read(&record).unwrap();
    let pid = serde_json::from_slice::<serde_json::Value>(&text).unwrap()["pid"].to_string();
    let signal = |name: &str| {
        let sent = std::process::Command::new("/bin/kill")
            .args([name, &pid])
            .status();
        assert!(sent.unwrap().success());
    };
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let mut window = Window {
        bridge,
        revision: 0,
    };
    window.focus(true);
    window.until("offered in front", 20, offered);
    // Publications while it reconnects are expected here.
    let settles = |what: &str, seconds: u64, wanted: &dyn Fn(&State) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        loop {
            let state = window.bridge.mailbox.lock().unwrap().take();
            if state.is_some_and(|state| wanted(&state.unwrap())) {
                return;
            }
            assert!(Instant::now() < deadline, "never {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    signal("-STOP");
    let end = Instant::now() + Duration::from_secs(14);
    let mut lost = false;
    while Instant::now() < end {
        if let Some(state) = window.bridge.mailbox.lock().unwrap().take() {
            let state = state.unwrap();
            lost |= state.reconnect_attempt.is_some() || state.home_phase != HomePhase::Live;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    signal("-CONT");
    assert!(lost, "the pause was never noticed");
    settles("offered after the pause", 30, &|state| {
        offered(state) && state.reconnect_attempt.is_none()
    });
    let started = |name: &str, count: usize| {
        scratch_tmux(&["-f", "/dev/null", "new-session", "-d", "-s", name]);
        let at = Instant::now();
        settles(name, 20, &|state| {
            state.home_phase == HomePhase::Live && state.sessions.len() == count
        });
        eprintln!("{name} shown after {} ms", at.elapsed().as_millis());
    };
    started("one", 1);
    std::thread::sleep(Duration::from_secs(8));
    started("two", 2);
    owner.shutdown().unwrap();
}

/// #1084: a click on "Create" opens the first session by itself.
/// `SMOKE_NO_TMUX=1` or `=leftover node --import tsx apps/tmux-gpui/bridge/manual/native-home-requests-smoke.mjs`
/// with `SMOKE_TEST=live_first_session_opens_after_it_is_created`.
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_first_session_opens_after_it_is_created() {
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let mut window = Window {
        bridge,
        revision: 0,
    };
    window.focus(true);
    let offer = window.until("offered in front", 20, offered);
    let create = Command::CreateLocalSession {
        request: offer.request,
        action: offer.local_session_create.unwrap().action,
    };
    window.bridge.commands.send(create).unwrap();
    let clicked = Instant::now();
    window.until("opened", 15, |state| {
        assert!(
            state.home_phase != HomePhase::Unavailable,
            "{}",
            state.status
        );
        state.surface == Surface::Workspace && state.selected_session.is_some()
    });
    eprintln!("opened after {} ms", clicked.elapsed().as_millis());
    // The daemon keeps a hidden session of its own beside it.
    let sessions = scratch_tmux(&["list-sessions", "-F", "#{session_name}"]);
    let created = sessions.lines().filter(|name| !name.starts_with('_'));
    assert_eq!(created.count(), 1, "{sessions}");
    owner.shutdown().unwrap();
}

#[path = "browser_native_local_first_session_view_tests.rs"]
mod view;
