//! One machine's chat lane (contract v1): the app follows daemon chats on one
//! WebSocket per machine and sends their commands. Only a daemon release that
//! knows the lane is asked, and only one whose capabilities offer it gets a
//! connection; any other daemon gets none, and no error.
//!
//! The lane opens like the bridge: the owner is proved, the socket that will
//! carry the bearer is proved to be that owner, and the record is checked
//! again before the upgrade. Unlike the bridge, it reconnects by itself, so
//! the chat stores outlive a dropped link: each followed chat resubscribes
//! from the last `seq` it applied, and the daemon answers with exactly the
//! events after it, or a snapshot.
use super::{
    CatalogSource,
    chat_store::{ChatLink, ChatStore},
    chat_wire::{self as wire, ChatCommand, ChatId, ChatWireError, ClientFrame, RequestId},
};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    net::{Shutdown, TcpStream},
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig};

pub use wire::CommandRefusal;

#[derive(Debug, thiserror::Error)]
pub enum ChatLaneError {
    #[error("chat lane owner unavailable")]
    Owner(#[from] super::Error),
    #[error("chat lane socket failed")]
    Io(#[from] std::io::Error),
    #[error("chat lane socket identity failed")]
    Identity(#[from] crate::tmux_ssh::IdentityError),
    #[error("chat lane websocket failed")]
    Socket(#[source] Box<tungstenite::Error>),
    #[error("chat lane protocol failed")]
    Protocol(#[from] ChatWireError),
    #[error("chat lane cancelled or closed")]
    Closed,
    #[error("chat lane deadline expired")]
    Timeout,
}
impl From<tungstenite::Error> for ChatLaneError {
    fn from(value: tungstenite::Error) -> Self {
        Self::Socket(Box::new(value))
    }
}

/// The lane as the view shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaneState {
    /// Proving the daemon and opening the lane.
    Connecting,
    /// Past the ready frame: chats follow live and commands go out.
    Live,
    /// The daemon offers no chat lane (an older daemon). Asked again later.
    Unsupported,
    /// The lane ended; it reconnects after a wait that grows with each
    /// failure in a row. The cause is in [`ChatLane::take_error`].
    Down { failures: u32 },
}

/// Why a command did not go out. Nothing reached the daemon.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SendError {
    #[error("chat is not followed on this lane")]
    NotFollowed,
    #[error("chat lane is not live")]
    NotLive,
    #[error("chat command is invalid")]
    Invalid(#[from] ChatWireError),
}

/// How the daemon answered a command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandOutcome {
    /// Done; a prompt names the turn it started.
    Done { turn: Option<u64> },
    /// Refused, and nothing changed.
    Refused(CommandRefusal),
    /// The lane dropped before the answer: the command may or may not have
    /// run. The chat's items say which.
    Lost,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandReply {
    pub request: RequestId,
    pub chat_id: ChatId,
    pub outcome: CommandOutcome,
}

/// How long the lane waits before it opens again.
#[derive(Clone, Copy, Debug)]
pub(super) struct Timings {
    pub(super) unsupported: Duration,
    pub(super) first_retry: Duration,
    pub(super) max_retry: Duration,
}
impl Default for Timings {
    fn default() -> Self {
        Self {
            unsupported: Duration::from_secs(600),
            first_retry: Duration::from_secs(2),
            max_retry: Duration::from_secs(60),
        }
    }
}
impl Timings {
    /// 2 s, 4 s, 8 s, … up to a minute, after `failures` in a row.
    fn after(&self, failures: u32) -> Duration {
        let doubled = self
            .first_retry
            .saturating_mul(1 << failures.saturating_sub(1).min(16));
        doubled.min(self.max_retry)
    }
}

enum Outgoing {
    Subscribe(ChatId),
    Unsubscribe(ChatId),
    Command(RequestId, ChatId, ChatCommand),
}

struct State {
    chats: BTreeMap<ChatId, ChatStore>,
    outbox: VecDeque<Outgoing>,
    in_flight: HashMap<RequestId, ChatId>,
    replies: VecDeque<CommandReply>,
    next_request: u64,
    lane: LaneState,
    error: Option<ChatLaneError>,
    /// Every state the lane entered, in order, so a test can read each
    /// transition instead of sampling `lane` and racing it.
    #[cfg(test)]
    transitions: Vec<LaneState>,
}
impl State {
    fn enter(&mut self, lane: LaneState) {
        self.lane = lane;
        #[cfg(test)]
        self.transitions.push(lane);
    }
}

struct Shared {
    stopped: Arc<AtomicBool>,
    state: Mutex<State>,
    /// Ends the wait between connections early when the lane is cancelled.
    pause: Condvar,
    socket: Mutex<Option<TcpStream>>,
    bell: Bell,
    /// Turns of the lane's loop, so a test can see an idle lane sleep.
    #[cfg(test)]
    turns: std::sync::atomic::AtomicU64,
}
impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn check(&self) -> Result<(), ChatLaneError> {
        if self.stopped.load(Ordering::Acquire) {
            Err(ChatLaneError::Closed)
        } else {
            Ok(())
        }
    }
    fn install(&self, socket: &TcpStream) -> Result<(), ChatLaneError> {
        let mut slot = self.socket.lock().map_err(|_| ChatLaneError::Closed)?;
        self.check()?;
        *slot = Some(socket.try_clone()?);
        Ok(())
    }
    fn cancel(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(mut slot) = self.socket.lock()
            && let Some(socket) = slot.take()
        {
            let _ = socket.shutdown(Shutdown::Both);
        }
        let _guard = self.state();
        self.pause.notify_all();
    }
}

/// The app's chat lane to one machine. Cheap to ask from the UI thread: every
/// call takes one short lock and never touches the socket.
pub struct ChatLane {
    shared: Arc<Shared>,
}

impl ChatLane {
    pub fn spawn(
        source: CatalogSource,
        wake: impl Fn() + Send + 'static,
    ) -> Result<Self, super::WorkerError> {
        Self::spawn_with(source, Timings::default(), wake)
    }

    pub(super) fn spawn_with(
        source: CatalogSource,
        timings: Timings,
        wake: impl Fn() + Send + 'static,
    ) -> Result<Self, super::WorkerError> {
        let shared = Arc::new(Shared {
            stopped: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(State {
                chats: BTreeMap::new(),
                outbox: VecDeque::new(),
                in_flight: HashMap::new(),
                replies: VecDeque::new(),
                next_request: 1,
                lane: LaneState::Connecting,
                error: None,
                #[cfg(test)]
                transitions: Vec::new(),
            }),
            pause: Condvar::new(),
            socket: Mutex::new(None),
            bell: Bell::new().map_err(super::WorkerError::Spawn)?,
            #[cfg(test)]
            turns: std::sync::atomic::AtomicU64::new(0),
        });
        let worker = shared.clone();
        thread::Builder::new()
            .name("tmux-chat-lane".into())
            .spawn(move || supervise(&source, &worker, &timings, &wake))
            .map_err(super::WorkerError::Spawn)?;
        Ok(Self { shared })
    }

    /// Follows a chat: a store for it, subscribed now if the lane is live and
    /// on every reconnect.
    pub fn follow(&self, chat_id: ChatId) {
        let mut state = self.shared.state();
        if state.chats.contains_key(&chat_id) {
            return;
        }
        state
            .chats
            .insert(chat_id.clone(), ChatStore::new(chat_id.clone()));
        if state.lane == LaneState::Live {
            state.outbox.push_back(Outgoing::Subscribe(chat_id));
            drop(state);
            self.shared.bell.ring();
        } else if let Some(store) = state.chats.get_mut(&chat_id) {
            store.set_link(ChatLink::Away);
        }
    }

    /// Stops following a chat and drops its store.
    pub fn unfollow(&self, chat_id: &ChatId) {
        let mut state = self.shared.state();
        if state.chats.remove(chat_id).is_none() || state.lane != LaneState::Live {
            return;
        }
        state
            .outbox
            .push_back(Outgoing::Unsubscribe(chat_id.clone()));
        drop(state);
        self.shared.bell.ring();
    }

    /// Sends a command for a followed chat while the lane is live. Its reply
    /// comes from [`take_replies`](Self::take_replies) under the returned id.
    pub fn send(&self, chat_id: &ChatId, command: ChatCommand) -> Result<RequestId, SendError> {
        command.check()?;
        let mut state = self.shared.state();
        if !state.chats.contains_key(chat_id) {
            return Err(SendError::NotFollowed);
        }
        if state.lane != LaneState::Live {
            return Err(SendError::NotLive);
        }
        let request = RequestId(state.next_request);
        ClientFrame::Command {
            request_id: request,
            chat_id,
            command: &command,
        }
        .encode()?;
        state.next_request += 1;
        state
            .outbox
            .push_back(Outgoing::Command(request, chat_id.clone(), command));
        drop(state);
        self.shared.bell.ring();
        Ok(request)
    }

    /// Reads a followed chat's store.
    pub fn read<R>(&self, chat_id: &ChatId, read: impl FnOnce(&ChatStore) -> R) -> Option<R> {
        self.shared.state().chats.get(chat_id).map(read)
    }
    /// The command replies since the last call, oldest first.
    pub fn take_replies(&self) -> Vec<CommandReply> {
        self.shared.state().replies.drain(..).collect()
    }
    pub fn state(&self) -> LaneState {
        self.shared.state().lane
    }
    /// Why the lane last went down, once.
    pub fn take_error(&self) -> Option<ChatLaneError> {
        self.shared.state().error.take()
    }
    pub fn cancel(&self) {
        self.shared.cancel();
    }
}
impl Drop for ChatLane {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// Opens the lane, and opens it again after it ends, until cancelled.
fn supervise(source: &CatalogSource, shared: &Shared, timings: &Timings, wake: &dyn Fn()) {
    let mut failures = 0u32;
    while shared.check().is_ok() {
        let mut reached = false;
        let end = run(source, shared, wake, &mut reached);
        if shared.check().is_err() {
            break;
        }
        let wait = {
            let mut state = shared.state();
            went_down(&mut state);
            match end {
                Ok(Lane::Unsupported) => {
                    failures = 0;
                    state.enter(LaneState::Unsupported);
                    timings.unsupported
                }
                Err(error) => {
                    failures = if reached { 1 } else { failures + 1 };
                    state.enter(LaneState::Down { failures });
                    state.error = Some(error);
                    crate::backoff::spread(timings.after(failures))
                }
            }
        };
        wake();
        let state = shared.state();
        let _ = shared
            .pause
            .wait_timeout_while(state, wait, |_| shared.check().is_ok());
    }
    let mut state = shared.state();
    went_down(&mut state);
}

/// The link dropped: every chat is away and keeps what it had, and every
/// command not yet answered is lost.
fn went_down(state: &mut State) {
    for store in state.chats.values_mut() {
        store.set_link(ChatLink::Away);
    }
    let mut lost: Vec<(RequestId, ChatId)> = state.in_flight.drain().collect();
    for outgoing in state.outbox.drain(..) {
        if let Outgoing::Command(request, chat_id, _) = outgoing {
            lost.push((request, chat_id));
        }
    }
    lost.sort_by_key(|(request, _)| request.0);
    state
        .replies
        .extend(lost.into_iter().map(|(request, chat_id)| CommandReply {
            request,
            chat_id,
            outcome: CommandOutcome::Lost,
        }));
}

enum Lane {
    Unsupported,
}

type Socket = tungstenite::WebSocket<TcpStream>;

fn run(
    source: &CatalogSource,
    shared: &Shared,
    wake: &dyn Fn(),
    reached: &mut bool,
) -> Result<Lane, ChatLaneError> {
    shared.check()?;
    shared.state().enter(LaneState::Connecting);
    let owner = source.discover(&shared.stopped)?;
    if !super::capability::knows_chat_lane(Some(owner.product_version())) {
        return Ok(Lane::Unsupported);
    }
    let offer = owner.post_resource(wire::CAPABILITY_PATH, b"{}")?;
    shared.check()?;
    if !wire::offers_lane(&offer) {
        return Ok(Lane::Unsupported);
    }
    let endpoint = owner.catalog_watch_endpoint()?;
    let socket = TcpStream::connect_timeout(&endpoint.address, Duration::from_millis(2500))?;
    shared.install(&socket)?;
    socket.set_nodelay(true)?;
    crate::tmux_ssh::verify_socket_identity(&socket, &endpoint.peer, Duration::from_millis(2500))?;
    shared.check()?;
    owner.check_watch_owner()?;
    // The proof and the credential-bearing upgrade share the exact owned socket.
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(Duration::from_millis(2500)))?;
    socket.set_write_timeout(Some(Duration::from_millis(2500)))?;
    let mut request = format!("ws://{}{}", endpoint.address, wire::PATH).into_client_request()?;
    let headers = request.headers_mut();
    headers.insert("Authorization", endpoint.authorization);
    headers.insert(
        "Sec-WebSocket-Protocol",
        tungstenite::http::HeaderValue::from_static(wire::SUBPROTOCOL),
    );
    let config = WebSocketConfig::default()
        .max_message_size(Some(wire::MAX_MESSAGE_BYTES))
        .max_frame_size(Some(wire::MAX_MESSAGE_BYTES))
        .write_buffer_size(0);
    let (mut socket, response) =
        tungstenite::client::client_with_config(request, socket, Some(config)).map_err(
            |error| match error {
                tungstenite::HandshakeError::Failure(error) => ChatLaneError::from(error),
                tungstenite::HandshakeError::Interrupted(_) => ChatLaneError::Timeout,
            },
        )?;
    socket.get_mut().set_read_timeout(Some(POLL))?;
    send(
        &mut socket,
        &ClientFrame::Hello {
            version: wire::VERSION,
        },
    )?;
    let silence = crate::tmux_heartbeat::Heartbeat::advertised(&response)
        .map_or(UNANSWERED, |heartbeat| heartbeat.silence());
    let ready_deadline = Instant::now() + Duration::from_secs(5);
    let mut ready = false;
    let mut heard = Instant::now();
    let mut pinged = heard;
    let mut readable = true;
    loop {
        shared.check()?;
        #[cfg(test)]
        shared.turns.fetch_add(1, Ordering::Relaxed);
        let now = Instant::now();
        if (!ready && now >= ready_deadline) || now.duration_since(heard) >= silence {
            return Err(ChatLaneError::Timeout);
        }
        if now.duration_since(pinged) >= PING_EVERY {
            socket.send(Message::Ping(Vec::new().into()))?;
            pinged = now;
        }
        let read = if readable {
            socket.read()
        } else {
            Err(tungstenite::Error::Io(
                std::io::ErrorKind::WouldBlock.into(),
            ))
        };
        match read {
            Ok(message) => {
                heard = Instant::now();
                shared.check()?;
                match message {
                    Message::Text(text) => {
                        let frame = wire::receive(text.as_str())?;
                        if !ready {
                            // Nothing but the ready frame may come first.
                            let wire::ServerFrame::Ready(_) = frame else {
                                return Err(ChatWireError::Malformed.into());
                            };
                            ready = true;
                            *reached = true;
                            open(&mut shared.state());
                        } else if dispatch(&mut shared.state(), frame)? {
                            wake();
                        }
                    }
                    // tungstenite queued the pong; send it now.
                    Message::Ping(_) => socket.flush()?,
                    Message::Pong(_) => {}
                    Message::Close(_) => return Err(ChatLaneError::Closed),
                    _ => return Err(ChatWireError::Malformed.into()),
                }
            }
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                readable = false;
            }
            Err(error) => return Err(error.into()),
        }
        if ready && flush_outbox(&mut socket, shared)? {
            wake();
        }
        if !readable {
            let until = [heard + silence, pinged + PING_EVERY]
                .into_iter()
                .chain((!ready).then_some(ready_deadline))
                .min();
            readable = shared.bell.wait(socket.get_ref(), until)?;
        }
    }
}

/// Past the ready frame: every followed chat subscribes from its last seq.
fn open(state: &mut State) {
    state.enter(LaneState::Live);
    state.outbox.clear();
    let chats: Vec<ChatId> = state.chats.keys().cloned().collect();
    for chat_id in chats {
        state.outbox.push_back(Outgoing::Subscribe(chat_id));
    }
}

/// Applies one frame; true when the view has something new to read.
fn dispatch(state: &mut State, frame: wire::ServerFrame) -> Result<bool, ChatLaneError> {
    use wire::ServerFrame as F;
    let resync = |state: &mut State, chat_id: ChatId| {
        state.outbox.push_back(Outgoing::Subscribe(chat_id));
    };
    match frame {
        F::Ready(_) => return Err(ChatWireError::Malformed.into()),
        F::Snapshot(frame) => {
            if let Some(store) = state.chats.get_mut(&frame.chat_id) {
                store.apply_snapshot(frame.snapshot);
            }
        }
        F::Catchup(frame) => {
            let Some(store) = state.chats.get_mut(&frame.chat_id) else {
                return Ok(false);
            };
            if store.apply_catchup(frame.after_seq, frame.events).is_err() {
                resync(state, frame.chat_id);
            }
        }
        F::Event(frame) => {
            let Some(store) = state.chats.get_mut(&frame.chat_id) else {
                return Ok(false);
            };
            if store.apply_live(frame.event).is_err() {
                resync(state, frame.chat_id);
            }
        }
        F::Saving(frame) => {
            return Ok(state
                .chats
                .get_mut(&frame.chat_id)
                .is_some_and(|store| store.set_saving(frame.problem)));
        }
        F::SubscribeRefused(frame) => {
            let link = match frame.reason {
                wire::SubscribeRefusal::UnknownChat => ChatLink::UnknownChat,
                wire::SubscribeRefusal::TooManySubscriptions => ChatLink::TooMany,
                wire::SubscribeRefusal::Unknown => ChatLink::Refused,
            };
            if let Some(store) = state.chats.get_mut(&frame.chat_id) {
                store.set_link(link);
            }
        }
        F::Result(frame) => reply(
            state,
            frame.request_id,
            CommandOutcome::Done { turn: frame.turn },
        ),
        F::Refused(frame) => reply(
            state,
            frame.request_id,
            CommandOutcome::Refused(frame.reason),
        ),
        F::Unknown => return Ok(false),
    }
    Ok(true)
}

fn reply(state: &mut State, request: RequestId, outcome: CommandOutcome) {
    if let Some(chat_id) = state.in_flight.remove(&request) {
        state.replies.push_back(CommandReply {
            request,
            chat_id,
            outcome,
        });
    }
}

/// Sends what the app queued; true when a store changed (a subscription
/// went out and its chat now waits for its snapshot or catch-up).
fn flush_outbox(socket: &mut Socket, shared: &Shared) -> Result<bool, ChatLaneError> {
    let mut changed = false;
    loop {
        let mut state = shared.state();
        let Some(outgoing) = state.outbox.pop_front() else {
            return Ok(changed);
        };
        let text = match &outgoing {
            Outgoing::Subscribe(chat_id) => {
                let Some(store) = state.chats.get_mut(chat_id) else {
                    continue;
                };
                store.set_link(ChatLink::Opening);
                changed = true;
                ClientFrame::Subscribe {
                    chat_id,
                    after_seq: store.resume_from(),
                }
                .encode()?
            }
            Outgoing::Unsubscribe(chat_id) => ClientFrame::Unsubscribe { chat_id }.encode()?,
            Outgoing::Command(request, chat_id, command) => {
                state.in_flight.insert(*request, chat_id.clone());
                ClientFrame::Command {
                    request_id: *request,
                    chat_id,
                    command,
                }
                .encode()?
            }
        };
        drop(state);
        socket.send(Message::Text(text.into()))?;
    }
}

fn send(socket: &mut Socket, frame: &ClientFrame<'_>) -> Result<(), ChatLaneError> {
    socket.send(Message::Text(frame.encode()?.into()))?;
    Ok(())
}

/// How long one read waits once the socket says it has bytes.
const POLL: Duration = Duration::from_millis(5);
const PING_EVERY: Duration = Duration::from_secs(15);
/// Three of this lane's own pings without any frame back.
const UNANSWERED: Duration = Duration::from_secs(45);

/// Wakes the lane from its wait when the app queues something, so a command
/// goes out at once without the lane polling while idle.
struct Bell {
    #[cfg(unix)]
    ring: std::os::unix::net::UnixStream,
    #[cfg(unix)]
    hear: std::os::unix::net::UnixStream,
}
impl Bell {
    #[cfg(unix)]
    fn new() -> std::io::Result<Self> {
        let (ring, hear) = std::os::unix::net::UnixStream::pair()?;
        ring.set_nonblocking(true)?;
        hear.set_nonblocking(true)?;
        Ok(Self { ring, hear })
    }
    #[cfg(not(unix))]
    fn new() -> std::io::Result<Self> {
        Ok(Self {})
    }
    fn ring(&self) {
        // A full buffer means rings are already waiting to be heard.
        #[cfg(unix)]
        let _ = std::io::Write::write(&mut &self.ring, &[0]);
    }
    /// Sleeps until the socket has bytes, the bell rings, or `until`. Whether
    /// the socket is worth reading; at `until` it is, so the read that finds
    /// nothing checks the deadlines.
    #[cfg(unix)]
    fn wait(&self, socket: &TcpStream, until: Option<Instant>) -> std::io::Result<bool> {
        use rustix::event::{PollFd, PollFlags, Timespec, poll};
        let timeout = until.and_then(|until| {
            Timespec::try_from(until.saturating_duration_since(Instant::now())).ok()
        });
        let mut fds = [
            PollFd::new(socket, PollFlags::IN),
            PollFd::new(&self.hear, PollFlags::IN),
        ];
        match poll(&mut fds, timeout.as_ref()) {
            Ok(0) | Err(rustix::io::Errno::INTR) => return Ok(true),
            Ok(_) => {}
            Err(error) => return Err(error.into()),
        }
        if !fds[1].revents().is_empty() {
            let mut rings = [0; 64];
            while matches!(std::io::Read::read(&mut &self.hear, &mut rings), Ok(n) if n > 0) {}
        }
        Ok(!fds[0].revents().is_empty())
    }
    /// Elsewhere the read timeout paces the loop.
    #[cfg(not(unix))]
    fn wait(&self, _: &TcpStream, _: Option<Instant>) -> std::io::Result<bool> {
        Ok(true)
    }
}

#[cfg(all(test, unix))]
#[path = "chat_lane_tests.rs"]
mod tests;
