use std::{
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use crossbeam_channel::{Receiver, SendTimeoutError, Sender, TrySendError, bounded};
use tungstenite::{
    Message, client::IntoClientRequest, handshake::HandshakeError, protocol::WebSocketConfig,
};

use super::compression::{self, Inflated};
use super::{ConnectOptions, Error, Event, MAX_CLIENT_BYTES, MAX_SERVER_BYTES, SUBPROTOCOL, wire};

/// How long one read waits for the rest of a frame. Between frames the worker
/// sleeps in [`wait`] instead (#855); only where that cannot be done does this
/// pace the loop.
const POLL: Duration = Duration::from_millis(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// attach-rtt: the redeem frame in the upgrade request, and the daemon's yes.
const REDEEM_HEADER: &str = "x-tmux-ide-redeem";
/// How often the worker measures the round trip with a ping of its own.
pub(super) fn ping_every() -> Duration {
    #[cfg(test)]
    if let Some(ms) = PING_EVERY_MS.with(std::cell::Cell::get) {
        return Duration::from_millis(ms);
    }
    Duration::from_secs(10)
}
#[cfg(test)]
thread_local! {
    /// Tests that measure the round trip shorten the period for streams
    /// spawned on their thread.
    pub(super) static PING_EVERY_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}
const READY_TIMEOUT: Duration = Duration::from_secs(5);
/// Commands from the window (keys, presence, viewport). The worker sends them
/// first every turn.
pub(super) const INPUT_LANE: usize = 256;
/// The state worker's feedback (ACKs, NACKs, receipts, graphics requests): 24
/// panes with 3 deliveries in flight and a receipt each, plus slack.
pub(super) const FEEDBACK_LANE: usize = 128;
/// How long a full lane is waited on before it is retried or given up.
const TICK: Duration = Duration::from_millis(16);
/// How long a full input lane is waited on before it counts as a backlog:
/// one tick, or what a test on this thread set.
fn input_wait() -> Duration {
    #[cfg(test)]
    if let Some(ms) = INPUT_WAIT_MS.with(std::cell::Cell::get) {
        return Duration::from_millis(ms);
    }
    TICK
}
#[cfg(test)]
thread_local! {
    /// Tests lengthen the wait for sends made on their thread.
    pub(super) static INPUT_WAIT_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

/// A pre-serialized existing protocol command, never a request to invent authority.
pub struct Command(String);

impl Command {
    pub fn from_json(json: String) -> Result<Self, Error> {
        if json.len() > MAX_CLIENT_BYTES {
            return Err(Error::FrameBound);
        }
        let value: serde_json::Value = serde_json::from_str(&json).map_err(Error::Json)?;
        let kind = value
            .get("type")
            .and_then(serde_json::Value::as_str)
            .ok_or(Error::Frame)?;
        if !matches!(
            kind,
            "presence"
                | "activity"
                | "authority-request"
                | "authority-release"
                | "input"
                | "viewport"
                | "semantic-intent"
                | "terminal-delivery-ack"
                | "terminal-projection-receipt"
                | "terminal-projection-materialize"
                | "terminal-delivery-nack"
                | "terminal-delivery-history-request"
                | "terminal-delivery-visibility"
                | "terminal-cell-pixels"
                | "terminal-graphics-request"
                | "terminal-graphics-local-release"
                | "terminal-surface-watch"
                | "terminal-surface-receiver"
                | "terminal-surface-retired"
                | "terminal-surface-fallback"
        ) {
            return Err(Error::Frame);
        }
        Ok(Self(json))
    }
}

struct Cancellation {
    cancelled: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
    bell: Bell,
    /// The last round trip a ping measured, in microseconds; 0 before one.
    rtt_us: std::sync::atomic::AtomicU64,
    /// How often the worker pings (read on the spawning thread).
    ping_every: Duration,
    /// How long a ping may go unanswered on a silent link (spawning thread).
    pong_limit: Duration,
    /// [`PaneStream::probe`] asked for a ping now.
    probe: AtomicBool,
    /// A probe's ping is unanswered: the link may be dead.
    probing: AtomicBool,
    /// How often the worker went round its loop: an idle stream must not.
    #[cfg(test)]
    wakes: std::sync::atomic::AtomicU64,
    /// Events read ahead of the consumer.
    #[cfg(test)]
    backlog: std::sync::atomic::AtomicUsize,
    /// Reads that waited on an empty socket.
    #[cfg(test)]
    blocked_reads: std::sync::atomic::AtomicU64,
    /// See `pinger::STEP_PER_READ`.
    #[cfg(test)]
    step: Duration,
}

impl Cancellation {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        if let Ok(socket) = self.socket.lock()
            && let Some(socket) = socket.as_ref()
        {
            // shutdown interrupts the worker's exact socket; no join or queued writes.
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    fn check(&self) -> Result<(), Error> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    fn probe(&self) {
        self.probing.store(true, Ordering::Release);
        self.probe.store(true, Ordering::Release);
        self.bell.ring();
    }
}

/// Every stream of this process, for [`probe_all`]. Ended ones are pruned as
/// streams are added and probed.
static STREAMS: Mutex<Vec<std::sync::Weak<Cancellation>>> = Mutex::new(Vec::new());

/// The Mac woke or its network changed: probe every open stream
/// ([`PaneStream::probe`]).
pub fn probe_all() {
    probe_each(&STREAMS);
}
/// Probes each open stream in `streams` and forgets the ended ones.
fn probe_each(streams: &Mutex<Vec<std::sync::Weak<Cancellation>>>) {
    let Ok(mut streams) = streams.lock() else {
        return;
    };
    streams.retain(|stream| {
        let Some(stream) = stream.upgrade().filter(|s| s.check().is_ok()) else {
            return false;
        };
        stream.probe();
        true
    });
}

#[cfg(test)]
impl PaneStream {
    /// [`probe_all`] over these streams only, so a test probes no other
    /// test's stream. Returns how many it kept as open.
    pub(super) fn probe_only(streams: &[&PaneStream]) -> usize {
        let registry = Mutex::new(
            (streams.iter())
                .map(|stream| Arc::downgrade(&stream.cancellation))
                .collect(),
        );
        probe_each(&registry);
        registry.lock().map_or(0, |kept| kept.len())
    }
    /// [`probe_all`] would reach this stream.
    pub(super) fn registered(&self) -> bool {
        STREAMS.lock().is_ok_and(|streams| {
            (streams.iter()).any(|s| std::ptr::eq(s.as_ptr(), Arc::as_ptr(&self.cancellation)))
        })
    }
}

/// Owns one physical connection. Dropping it cancels without joining or replaying.
pub struct PaneStream {
    input: Sender<Command>,
    feedback: Sender<Command>,
    events: Receiver<Event>,
    completion: Receiver<Error>,
    cancellation: Arc<Cancellation>,
}

impl PaneStream {
    /// Validates locally, then performs all connection and wire work off the caller thread.
    pub fn spawn(mut options: ConnectOptions) -> Result<Self, Error> {
        let peer = options.remote_peer.take();
        Self::spawn_inner(options, peer)
    }
    /// Prove the SSH-discovered peer on the physical socket before upgrading or
    /// redeeming. The expected identity contains no reusable daemon credential.
    pub fn spawn_remote(
        mut options: ConnectOptions,
        peer: crate::tmux_ssh::PeerIdentity,
    ) -> Result<Self, Error> {
        options.remote_peer = Some(peer);
        Self::spawn(options)
    }
    fn spawn_inner(
        options: ConnectOptions,
        peer: Option<crate::tmux_ssh::PeerIdentity>,
    ) -> Result<Self, Error> {
        options.descriptor.validate()?;
        validate_headers(&options)?;
        let (input_tx, input) = bounded(INPUT_LANE);
        let (feedback_tx, feedback) = bounded(FEEDBACK_LANE);
        let (events_tx, events) = bounded(8);
        let (completion_tx, completion) = bounded(1);
        let cancellation = Arc::new(Cancellation {
            cancelled: AtomicBool::new(false),
            socket: Mutex::new(None),
            bell: Bell::new()?,
            rtt_us: std::sync::atomic::AtomicU64::new(0),
            ping_every: ping_every(),
            pong_limit: super::pinger::pong_limit(),
            probe: AtomicBool::new(false),
            probing: AtomicBool::new(false),
            #[cfg(test)]
            wakes: std::sync::atomic::AtomicU64::new(0),
            #[cfg(test)]
            backlog: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            blocked_reads: std::sync::atomic::AtomicU64::new(0),
            #[cfg(test)]
            step: super::pinger::STEP_PER_READ.with(std::cell::Cell::get),
        });
        let worker_cancellation = Arc::clone(&cancellation);
        if let Ok(mut streams) = STREAMS.lock() {
            streams.retain(|stream| stream.strong_count() > 0);
            streams.push(Arc::downgrade(&cancellation));
        }
        thread::Builder::new()
            .name("tmux-pane-stream".into())
            .spawn(move || {
                // Keep events connected until the terminal result is published. Otherwise
                // a consumer can observe EOF first and lose the actual failure reason.
                let completion_guard = events_tx.clone();
                let lanes = Lanes { input, feedback };
                let result = run(options, peer, lanes, events_tx, &worker_cancellation);
                let error = if worker_cancellation.check().is_err() {
                    Error::Cancelled
                } else {
                    result.err().unwrap_or(Error::Disconnected)
                };
                worker_cancellation.cancel();
                let _ = completion_tx.try_send(error);
                drop(completion_guard);
            })?;
        Ok(Self {
            input: input_tx,
            feedback: feedback_tx,
            events,
            completion,
            cancellation,
        })
    }

    /// Queues a command from the window. A full lane is waited on for one
    /// tick before it counts as a backlog.
    pub fn try_send(&self, command: Command) -> Result<(), Error> {
        self.cancellation.check()?;
        let command = match self.input.try_send(command) {
            Ok(()) => None,
            Err(TrySendError::Full(command)) => Some(command),
            Err(TrySendError::Disconnected(_)) => return Err(Error::Disconnected),
        };
        if let Some(command) = command {
            // Whatever is queued already is there for the worker to send.
            self.cancellation.bell.ring();
            self.input
                .send_timeout(command, input_wait())
                .map_err(|error| match error {
                    SendTimeoutError::Timeout(_) => Error::CommandBacklog,
                    SendTimeoutError::Disconnected(_) => Error::Disconnected,
                })?;
        }
        // After the command is queued, so a worker that wakes finds it.
        self.cancellation.bell.ring();
        Ok(())
    }

    /// Queues the state worker's feedback (an ACK, a NACK, a receipt, a
    /// graphics request). It waits for room instead of failing: the worker
    /// drains the lane every turn it is not fenced, and a fence ends with the
    /// frame that set it.
    pub fn send_feedback(&self, mut command: Command) -> Result<(), Error> {
        loop {
            self.cancellation.check()?;
            match self.feedback.try_send(command) {
                Ok(()) => break,
                Err(TrySendError::Disconnected(_)) => return Err(Error::Disconnected),
                Err(TrySendError::Full(pending)) => command = pending,
            }
            self.cancellation.bell.ring();
            match self.feedback.send_timeout(command, TICK) {
                Ok(()) => break,
                Err(SendTimeoutError::Disconnected(_)) => return Err(Error::Disconnected),
                Err(SendTimeoutError::Timeout(pending)) => command = pending,
            }
        }
        self.cancellation.bell.ring();
        Ok(())
    }

    /// How often the worker has gone round its loop so far.
    #[cfg(test)]
    pub(super) fn wakes(&self) -> u64 {
        self.cancellation.wakes.load(Ordering::Relaxed)
    }
    /// How many events the worker holds ahead of the consumer.
    #[cfg(test)]
    pub(super) fn backlog(&self) -> usize {
        self.cancellation.backlog.load(Ordering::Relaxed)
    }
    /// How many reads waited on an empty socket.
    #[cfg(test)]
    pub(super) fn blocked_reads(&self) -> u64 {
        self.cancellation.blocked_reads.load(Ordering::Relaxed)
    }

    /// The connection's round trip as the last answered ping measured it;
    /// `None` before the first answer.
    pub fn rtt(&self) -> Option<Duration> {
        let micros = self.cancellation.rtt_us.load(Ordering::Relaxed);
        (micros > 0).then(|| Duration::from_micros(micros))
    }

    /// Asks whether the link is still there (the Mac woke, the network
    /// changed): a ping now, unless one is already unanswered. No answer, and
    /// nothing else, within the pong limit ends the stream as `Silent`.
    pub fn probe(&self) {
        if self.cancellation.check().is_err() {
            return;
        }
        self.cancellation.probe();
    }

    /// A probe is waiting for its answer: keys sent now may be lost.
    pub fn probing(&self) -> bool {
        self.cancellation.probing.load(Ordering::Acquire)
    }

    pub fn events(&self) -> &Receiver<Event> {
        &self.events
    }

    /// Exactly one terminal result, even if the event queue filled. Never clone these receivers.
    pub fn completion(&self) -> &Receiver<Error> {
        &self.completion
    }

    pub fn cancel(&self) {
        self.cancellation.cancel();
    }
}

impl Drop for PaneStream {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn validate_headers(options: &ConnectOptions) -> Result<(), Error> {
    if options.origin.is_empty()
        || options.origin.len() > 2048
        || options.host_client_id.is_empty()
        || options.host_client_id.len() > 4096
    {
        return Err(Error::Headers);
    }
    for value in [
        &options.origin,
        &options.host_client_id,
        &options.descriptor.request_id,
    ] {
        tungstenite::http::HeaderValue::from_str(value).map_err(|_| Error::Headers)?;
    }
    Ok(())
}

/// Observe read-ahead without retaining or copying terminal payloads.
struct Stream {
    socket: TcpStream,
    boundary: super::boundary::Boundary,
    /// When the peer last sent any bytes: a frame, part of one, or a ping.
    heard: Instant,
    /// Reads that waited on an empty socket.
    #[cfg(test)]
    blocked_reads: u64,
    /// How far this stream's clock is ahead, and its step (`pinger::STEP_PER_READ`).
    #[cfg(test)]
    ahead: Duration,
    #[cfg(test)]
    step: Duration,
}

impl Stream {
    /// The clock that silence and the pings are judged by.
    fn now(&self) -> Instant {
        #[cfg(test)]
        return Instant::now() + self.ahead;
        #[cfg(not(test))]
        Instant::now()
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        // Only the rest of a begun frame is waited for (the read timeout).
        if !self.boundary.is_partial() && !has_bytes(&self.socket)? {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        // Never past the end of the current frame: under a flood, a read of
        // whatever is there would end inside the next frame every time, and
        // its fence would hold commands back for as long as the flood lasts.
        let most = self
            .boundary
            .until_boundary()
            .unwrap_or(buf.len())
            .min(buf.len());
        let read = match self.socket.read(&mut buf[..most]) {
            Ok(read) => read,
            Err(error) => {
                #[cfg(test)]
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) {
                    self.blocked_reads += 1;
                }
                return Err(error);
            }
        };
        if read > 0 {
            #[cfg(test)]
            {
                self.ahead += self.step;
            }
            self.heard = self.now();
        }
        self.boundary.observe(&buf[..read]);
        if self.boundary.binary_oversized() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "binary graphics bound exceeded",
            ));
        }
        Ok(read)
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.socket.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

/// The two command lanes the worker sends from, window input first.
struct Lanes {
    input: Receiver<Command>,
    feedback: Receiver<Command>,
}

impl Lanes {
    fn is_empty(&self) -> bool {
        self.input.is_empty() && self.feedback.is_empty()
    }

    /// Sends what is queued now, window input before feedback. Whether any
    /// command went out.
    fn send<S: Read + Write>(
        &self,
        socket: &mut tungstenite::WebSocket<S>,
        cancel: &Cancellation,
    ) -> Result<bool, Error> {
        let mut sent = false;
        for (lane, most) in [(&self.input, INPUT_LANE), (&self.feedback, FEEDBACK_LANE)] {
            for _ in 0..most {
                cancel.check()?;
                let Ok(command) = lane.try_recv() else {
                    break;
                };
                socket.send(Message::Text(command.0.into()))?;
                sent = true;
            }
        }
        Ok(sent)
    }
}

fn run(
    options: ConnectOptions,
    peer: Option<crate::tmux_ssh::PeerIdentity>,
    commands: Lanes,
    events: Sender<Event>,
    cancel: &Cancellation,
) -> Result<(), Error> {
    cancel.check()?;
    let url = options.descriptor.validate()?;
    // Never resolve a hostname from an issued capability. localhost is the literal loopback.
    let ip = if url.host_str() == Some("[::1]") {
        IpAddr::V6(Ipv6Addr::LOCALHOST)
    } else {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    };
    let port = url.port().ok_or(Error::Descriptor)?;
    let mut options = options;
    // A socket proven while the open was in flight (attach-rtt) stands in for
    // the dial and the proof below; it was proven against this same peer.
    let prepared = match (options.upgrade.prepared.take(), &peer, ip) {
        (Some(prepared), Some(peer), IpAddr::V4(_)) => prepared.take(port, peer, CONNECT_TIMEOUT),
        _ => None,
    };
    let proven = prepared.is_some();
    let socket = match prepared {
        Some(socket) => socket,
        None => {
            let socket = TcpStream::connect_timeout(&SocketAddr::new(ip, port), CONNECT_TIMEOUT)?;
            socket.set_nodelay(true)?;
            socket.set_nonblocking(true)?;
            socket
        }
    };
    {
        let mut owned = cancel.socket.lock().map_err(|_| Error::Cancelled)?;
        cancel.check()?;
        *owned = Some(socket.try_clone()?);
    }
    // #991: only a stream on a remote (SSH) route asks for compression.
    let ask_compression = peer.is_some();
    if let Some(peer) = peer
        && !proven
    {
        crate::tmux_ssh::verify_socket_identity(&socket, &peer, CONNECT_TIMEOUT)
            .map_err(Error::RemoteIdentity)?;
        cancel.check()?;
    }
    let mut request = options
        .descriptor
        .web_socket_url
        .as_str()
        .into_client_request()?;
    for (key, value) in [
        ("Origin", options.origin.as_str()),
        ("X-Tmux-Ide-Host-Client-Id", options.host_client_id.as_str()),
        (
            "X-Tmux-Ide-Request-Id",
            options.descriptor.request_id.as_str(),
        ),
        ("Sec-WebSocket-Protocol", SUBPROTOCOL),
    ] {
        request.headers_mut().insert(
            tungstenite::http::HeaderName::from_bytes(key.as_bytes())
                .map_err(|_| Error::Headers)?,
            tungstenite::http::HeaderValue::from_str(value).map_err(|_| Error::Headers)?,
        );
    }
    let redeem = wire::redeem(&options)?;
    if redeem.len() > MAX_CLIENT_BYTES {
        return Err(Error::FrameBound);
    }
    if options.upgrade.redeem_in_upgrade {
        use base64::Engine as _;
        let carried = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(redeem.as_bytes());
        let mut value =
            tungstenite::http::HeaderValue::from_str(&carried).map_err(|_| Error::Headers)?;
        value.set_sensitive(true);
        request.headers_mut().insert(REDEEM_HEADER, value);
    }
    if ask_compression {
        request.headers_mut().insert(
            compression::HEADER,
            tungstenite::http::HeaderValue::from_static(compression::DEFLATE_V1),
        );
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_SERVER_BYTES))
        .max_frame_size(Some(MAX_SERVER_BYTES))
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_CLIENT_BYTES * 2);
    let stream = Stream {
        socket,
        boundary: super::boundary::Boundary::default(),
        heard: Instant::now(),
        #[cfg(test)]
        blocked_reads: 0,
        #[cfg(test)]
        ahead: Duration::ZERO,
        #[cfg(test)]
        step: cancel.step,
    };
    let deadline = Instant::now() + READY_TIMEOUT;
    let mut handshake = tungstenite::client::client_with_config(request, stream, Some(config));
    let (mut socket, response) = loop {
        cancel.check()?;
        if Instant::now() >= deadline {
            return Err(Error::ReadyTimeout);
        }
        match handshake {
            Ok(connection) => break connection,
            Err(HandshakeError::Failure(error)) => return Err(error.into()),
            Err(HandshakeError::Interrupted(mid)) => {
                thread::sleep(POLL);
                handshake = mid.handshake();
            }
        }
    };
    if response
        .headers()
        .get("Sec-WebSocket-Protocol")
        .and_then(|value| value.to_str().ok())
        != Some(SUBPROTOCOL)
    {
        return Err(Error::Identity);
    }
    // Only a daemon that says it pings may be judged by its silence.
    let silence = crate::tmux_heartbeat::Heartbeat::advertised(&response)
        .map(|heartbeat| heartbeat.silence());
    socket.get_mut().socket.set_nonblocking(false)?;
    socket.get_mut().socket.set_read_timeout(Some(POLL))?;
    socket
        .get_mut()
        .socket
        .set_write_timeout(Some(Duration::from_millis(250)))?;
    cancel.check()?;
    // A daemon that took the frame from the upgrade says so; to any other the
    // frame goes on the socket as before. Never both: one ticket, one redeem.
    let carried = options.upgrade.redeem_in_upgrade
        && response
            .headers()
            .get(REDEEM_HEADER)
            .is_some_and(|value| value.as_bytes() == b"accepted");
    if !carried {
        socket.send(Message::Text(redeem.into()))?;
    }
    // #991: only an answer to our own ask turns compression on.
    let mut inflater = (ask_compression
        && response
            .headers()
            .get(compression::HEADER)
            .is_some_and(|value| value.as_bytes() == compression::DEFLATE_V1.as_bytes()))
    .then(compression::Inflater::new);
    let mut verified = false;
    let mut live = wire::Live::new(&options);
    // Whether the socket may have bytes, or tungstenite a whole frame read
    // ahead: true until a read finds nothing.
    let mut readable = true;
    // Events the consumer has no room for yet. Reads stop when it is full,
    // so a slow consumer backpressures TCP instead of ending the stream.
    let mut backlog = Backlog::default();
    // A ping of our own, answered by the daemon's WebSocket, measures the
    // round trip (the reveal hold is bounded by it) and finds a dead link.
    let mut pinger = super::pinger::Pinger::new(cancel.ping_every, cancel.pong_limit);
    // Every way the stream ends hands the consumer the events already read
    // first, so no exit can drop them.
    let outcome = (|| -> Result<(), Error> {
        loop {
            cancel.check()?;
            #[cfg(test)]
            cancel.wakes.fetch_add(1, Ordering::Relaxed);
            if !verified && Instant::now() >= deadline {
                return Err(Error::ReadyTimeout);
            }
            backlog.flush(&events)?;
            // Commands go out before the next read, every turn. A fragmented
            // message is retained by tungstenite: a timeout cannot release
            // application commands against the state preceding that unfinished
            // message.
            let fenced = !verified || socket.get_ref().boundary.is_partial();
            if !fenced {
                let sent = commands.send(&mut socket, cancel)?;
                let probe = cancel.probe.swap(false, Ordering::AcqRel);
                let now = socket.get_ref().now();
                if pinger.due(now, socket.get_ref().heard, probe, sent) {
                    let payload = uuid::Uuid::new_v4().as_bytes()[..8]
                        .try_into()
                        .unwrap_or([0; 8]);
                    socket.send(Message::Ping(payload.to_vec().into()))?;
                    pinger.sent(payload, now);
                }
            }
            // A full backlog stops the reads. Events are pushed only when a
            // message ends, and a read never passes the end of its frame, so a
            // full backlog never leaves a begun frame, or its fence, behind.
            let room = backlog.has_room();
            if !room {
                // Bytes left unread on purpose are not silence.
                let now = socket.get_ref().now();
                socket.get_mut().heard = now;
            }
            if readable && room {
                match socket.read() {
                    Ok(Message::Text(text)) if inflater.is_none() => {
                        take_text(&text, &options, &mut live, &mut verified, &mut backlog)?;
                    }
                    Ok(Message::Binary(bytes)) => match inflater.as_mut() {
                        None => take_binary(&bytes, verified, &live, &mut backlog)?,
                        Some(inflater) => match inflater.inflate(&bytes, MAX_SERVER_BYTES)? {
                            Inflated::Text(text) => {
                                take_text(&text, &options, &mut live, &mut verified, &mut backlog)?
                            }
                            Inflated::Binary(bytes) => {
                                take_binary(&bytes, verified, &live, &mut backlog)?
                            }
                        },
                    },
                    Ok(Message::Pong(payload)) => {
                        if let Some(rtt) = pinger.pong(payload.as_ref()) {
                            let micros = u64::try_from(rtt.as_micros()).unwrap_or(u64::MAX);
                            cancel.rtt_us.store(micros.max(1), Ordering::Relaxed);
                            cancel.probing.store(false, Ordering::Release);
                        }
                    }
                    Ok(Message::Ping(_)) => {}
                    Ok(Message::Close(frame)) => {
                        return Err(frame.map_or(Error::Disconnected, |frame| {
                            Error::Closed(super::Close::new(frame.code.into(), &frame.reason))
                        }));
                    }
                    Ok(_) => return Err(Error::Frame),
                    Err(tungstenite::Error::Io(error))
                        if matches!(
                            error.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) =>
                    {
                        // Checked only after a read that found nothing, so bytes that
                        // waited in the buffer (the app was suspended) count first.
                        let heard = socket.get_ref().heard;
                        let now = socket.get_ref().now();
                        if silence.is_some_and(|limit| now.duration_since(heard) >= limit)
                            || pinger.dead(heard, now)
                        {
                            return Err(Error::Silent);
                        }
                        readable = false;
                    }
                    Err(
                        tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed,
                    ) => {
                        return Err(Error::Disconnected);
                    }
                    Err(error) => return Err(error.into()),
                }
                #[cfg(test)]
                cancel
                    .blocked_reads
                    .store(socket.get_ref().blocked_reads, Ordering::Relaxed);
                if readable {
                    continue;
                }
            }
            backlog.flush(&events)?;
            #[cfg(test)]
            cancel.backlog.store(backlog.len(), Ordering::Relaxed);
            let fenced = !verified || socket.get_ref().boundary.is_partial();
            if fenced || commands.is_empty() {
                let room = backlog.has_room();
                let quiet = silence.map(|limit| socket.get_ref().heard + limit);
                let until = quiet
                    .into_iter()
                    .chain((!verified).then_some(deadline))
                    .chain(verified.then(|| pinger.wake_at(socket.get_ref().heard)))
                    // The consumer does not ring: look again for its room.
                    .chain((!backlog.is_empty()).then(|| Instant::now() + POLL))
                    .min();
                // A socket that is not to be read is not watched: it would wake
                // the wait at once for bytes left there on purpose.
                let socket_ready = wait(
                    room.then_some(&socket.get_ref().socket),
                    &cancel.bell,
                    until,
                )?;
                if room {
                    readable = socket_ready;
                }
            }
        }
    })();
    backlog.finish(&events, cancel)?;
    outcome
}

/// A text message: the first one verifies the stream.
fn take_text(
    text: &str,
    options: &ConnectOptions,
    live: &mut wire::Live,
    verified: &mut bool,
    backlog: &mut Backlog,
) -> Result<(), Error> {
    let event = wire::parse_live(text, options, live, *verified)?;
    *verified = true;
    backlog.push(event, text.len());
    Ok(())
}

/// A binary message, only after the stream is verified and within its bound.
fn take_binary(
    bytes: &[u8],
    verified: bool,
    live: &wire::Live,
    backlog: &mut Backlog,
) -> Result<(), Error> {
    if !verified || bytes.len() > 8 + 4096 + 512 * 1024 {
        return Err(Error::FrameBound);
    }
    backlog.push(wire::parse_binary_live(bytes, live)?, bytes.len());
    Ok(())
}

pub(super) const BACKLOG_EVENTS: usize = 64;
pub(super) const BACKLOG_BYTES: usize = 4 * MAX_SERVER_BYTES;
/// How long a closing stream waits for the consumer to take one more event.
const FINISH: Duration = Duration::from_secs(5);

/// Events read ahead of the consumer, in order. The worker never blocks on
/// the consumer: it stops reading instead.
#[derive(Default)]
struct Backlog {
    events: std::collections::VecDeque<(Event, usize)>,
    bytes: usize,
}

impl Backlog {
    fn push(&mut self, event: Event, bytes: usize) {
        self.bytes += bytes;
        self.events.push_back((event, bytes));
    }
    fn has_room(&self) -> bool {
        self.events.len() < BACKLOG_EVENTS && self.bytes < BACKLOG_BYTES
    }
    fn is_empty(&self) -> bool {
        self.events.is_empty()
    }
    #[cfg(test)]
    fn len(&self) -> usize {
        self.events.len()
    }
    /// The stream ended, however it ended: what was read before the end
    /// reaches the consumer first. A consumer that takes nothing for 5 s
    /// loses the rest.
    fn finish(&mut self, events: &Sender<Event>, cancel: &Cancellation) -> Result<(), Error> {
        let mut deadline = Instant::now() + FINISH;
        while let Some((mut event, bytes)) = self.events.pop_front() {
            loop {
                cancel.check()?;
                if Instant::now() >= deadline {
                    return Ok(());
                }
                match events.send_timeout(event, POLL) {
                    Ok(()) => break,
                    Err(SendTimeoutError::Timeout(pending)) => event = pending,
                    Err(SendTimeoutError::Disconnected(_)) => return Err(Error::Cancelled),
                }
            }
            self.bytes -= bytes;
            deadline = Instant::now() + FINISH;
        }
        Ok(())
    }
    /// Hands the consumer what it has room for, never waiting.
    fn flush(&mut self, events: &Sender<Event>) -> Result<(), Error> {
        while let Some((event, bytes)) = self.events.pop_front() {
            match events.try_send(event) {
                Ok(()) => self.bytes -= bytes,
                Err(TrySendError::Full(event)) => {
                    self.events.push_front((event, bytes));
                    break;
                }
                Err(TrySendError::Disconnected(_)) => return Err(Error::Cancelled),
            }
        }
        Ok(())
    }
}

/// Wakes the worker from [`wait`] when a command is queued (a cancelled
/// stream's socket is shut down, which wakes it too). Rung after the fact: a ring that finds the worker awake leaves
/// a byte that ends its next wait at once, where it finds the command.
struct Bell {
    #[cfg(unix)]
    ring: std::os::unix::net::UnixStream,
    #[cfg(unix)]
    hear: std::os::unix::net::UnixStream,
}

impl Bell {
    #[cfg(unix)]
    fn new() -> io::Result<Self> {
        let (ring, hear) = std::os::unix::net::UnixStream::pair()?;
        ring.set_nonblocking(true)?;
        hear.set_nonblocking(true)?;
        Ok(Self { ring, hear })
    }
    #[cfg(not(unix))]
    fn new() -> io::Result<Self> {
        Ok(Self {})
    }
    fn ring(&self) {
        // A full buffer means rings are already waiting to be heard.
        #[cfg(unix)]
        let _ = (&self.ring).write(&[0]);
    }
    #[cfg(unix)]
    fn silence(&self) {
        let mut rings = [0; 64];
        while matches!((&self.hear).read(&mut rings), Ok(read) if read > 0) {}
    }
}

/// Sleeps until the socket has bytes or is closed, the bell rings, or `until`
/// passes (#855: the read timeout alone woke an idle stream 200 times a
/// second). Whether the socket is worth reading; at `until` it is, so that the
/// read that finds nothing checks the deadlines. With no socket, only the
/// bell and `until` end it.
#[cfg(unix)]
fn wait(socket: Option<&TcpStream>, bell: &Bell, until: Option<Instant>) -> Result<bool, Error> {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let timeout = until
        .and_then(|until| Timespec::try_from(until.saturating_duration_since(Instant::now())).ok());
    let mut fds = vec![PollFd::new(&bell.hear, PollFlags::IN)];
    if let Some(socket) = socket {
        fds.push(PollFd::new(socket, PollFlags::IN));
    }
    match poll(&mut fds, timeout.as_ref()) {
        Ok(0) | Err(rustix::io::Errno::INTR) => return Ok(true),
        Ok(_) => {}
        Err(error) => return Err(io::Error::from(error).into()),
    }
    if !fds[0].revents().is_empty() {
        bell.silence();
    }
    Ok(fds.get(1).is_some_and(|fd| !fd.revents().is_empty()))
}

/// Elsewhere the read timeout paces the loop, as before #855.
#[cfg(not(unix))]
fn wait(socket: Option<&TcpStream>, _: &Bell, _: Option<Instant>) -> Result<bool, Error> {
    if socket.is_none() {
        thread::sleep(POLL);
    }
    Ok(true)
}

/// Whether the socket has bytes right now. Between frames a read never waits
/// on the socket: the worker sleeps in [`wait`], where a command's bell
/// wakes it.
#[cfg(unix)]
fn has_bytes(socket: &TcpStream) -> io::Result<bool> {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let mut fds = [PollFd::new(socket, PollFlags::IN)];
    let now = Timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    match poll(&mut fds, Some(&now)) {
        Ok(_) => Ok(!fds[0].revents().is_empty()),
        Err(rustix::io::Errno::INTR) => Ok(true),
        Err(error) => Err(error.into()),
    }
}
#[cfg(not(unix))]
fn has_bytes(_: &TcpStream) -> io::Result<bool> {
    Ok(true)
}
