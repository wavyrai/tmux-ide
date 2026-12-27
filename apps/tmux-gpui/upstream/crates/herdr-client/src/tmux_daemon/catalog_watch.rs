//! Single-generation, read-only catalog notifications. Socket cancellation is
//! immediate; failure is sticky and reconnect is an explicit owner's decision.
use super::{
    CatalogEventEffect, CatalogEvents, CatalogIdentity, CatalogSource, FleetCatalog, PushedAgents,
    WorkerError,
};
use std::{
    net::{Shutdown, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig};
#[derive(Debug, thiserror::Error)]
pub enum CatalogWatchError {
    #[error("catalog notification owner unavailable")]
    Owner(#[from] super::Error),
    #[error("catalog notification socket failed")]
    Io(#[from] std::io::Error),
    #[error("catalog notification socket identity failed")]
    Identity(#[from] crate::tmux_ssh::IdentityError),
    #[error("catalog notification protocol failed")]
    Protocol(#[from] super::CatalogEventError),
    #[error("catalog notification websocket failed")]
    Socket(#[source] Box<tungstenite::Error>),
    #[error("catalog notification lane cancelled or closed")]
    Closed,
    #[error("catalog notification deadline expired")]
    Timeout,
}
impl From<tungstenite::Error> for CatalogWatchError {
    fn from(value: tungstenite::Error) -> Self {
        Self::Socket(Box::new(value))
    }
}
#[derive(Default)]
struct Cancellation {
    stopped: Arc<AtomicBool>,
    socket: Mutex<Option<TcpStream>>,
    /// Set once the live lane confirms the daemon pushes fleet changes.
    fleet_push: AtomicBool,
    /// The last sequence the lane has seen, for a later resume.
    sequence: AtomicU64,
    /// The lane passed its barrier.
    live: AtomicBool,
    /// See [`CatalogWatchWorker::settled`].
    unacknowledged: AtomicBool,
    /// [`probe_all`] asked for a ping now: the Mac woke or its network changed.
    probe: AtomicBool,
    /// The daemon granted pushed catalogs / agent rows on this lane (#979).
    catalog: AtomicBool,
    agents: AtomicBool,
}
/// Every catalog lane of this process, for [`probe_all`]. Ended ones are
/// pruned as lanes are added and probed.
static LANES: Mutex<Vec<std::sync::Weak<Cancellation>>> = Mutex::new(Vec::new());
/// The Mac woke or its network changed: every open catalog lane pings at once
/// and ends as [`CatalogWatchError::Timeout`] if nothing at all comes back
/// for [`PROBE_SILENCE`], after one retry, so a link that died without
/// closing is found in 15 s, not after [`UNANSWERED`] (cards #876, #886).
/// A slow answer keeps the lane. The app calls
/// this with `tmux_stream::probe_all`, from the same wake and network watch.
pub fn probe_all() {
    let Ok(mut lanes) = LANES.lock() else {
        return;
    };
    lanes.retain(|lane| {
        let Some(lane) = lane.upgrade().filter(|lane| lane.check().is_ok()) else {
            return false;
        };
        lane.probe.store(true, Ordering::Release);
        true
    });
}
impl Cancellation {
    fn check(&self) -> Result<(), CatalogWatchError> {
        if self.stopped.load(Ordering::Acquire) {
            Err(CatalogWatchError::Closed)
        } else {
            Ok(())
        }
    }
    fn install(&self, socket: &TcpStream) -> Result<(), CatalogWatchError> {
        let mut slot = self.socket.lock().map_err(|_| CatalogWatchError::Closed)?;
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
    }
}
/// A change notice and the lane's end are kept apart: an error never
/// overwrites a change that hasn't been taken yet, so a change seen just
/// before a drop still reaches the caller (`poll` returns it first).
#[derive(Default)]
struct Notices {
    changed: bool,
    failed: Option<CatalogWatchError>,
    /// The latest pushed catalog and the sequence its read started at.
    catalog: Option<(u64, FleetCatalog)>,
    /// Pushed agent rows not taken yet, the latest per session.
    agents: Vec<PushedAgents>,
}
/// More sessions' pushed rows than this waiting: drop them and read.
const MAX_PENDING_AGENTS: usize = 512;
impl Notices {
    fn push(&mut self, pushed: Pushed) {
        match pushed {
            Pushed::Catalog(read_start, catalog) => self.catalog = Some((read_start, catalog)),
            Pushed::Agents(agents) => {
                self.agents.retain(|kept| {
                    kept.scope != agents.scope || kept.live_session_id != agents.live_session_id
                });
                if self.agents.len() >= MAX_PENDING_AGENTS {
                    self.agents.clear();
                    self.changed = true;
                } else {
                    self.agents.push(agents);
                }
            }
        }
    }
}
type Mailbox = Arc<Mutex<Notices>>;
pub struct CatalogWatchWorker {
    cancel: Arc<Cancellation>,
    mailbox: Mailbox,
    finished: mpsc::Receiver<()>,
}
impl CatalogWatchWorker {
    pub fn spawn(
        source: CatalogSource,
        expected: CatalogIdentity,
        wake: impl Fn() + Send + 'static,
    ) -> Result<Self, WorkerError> {
        Self::resume(source, expected, None, wake)
    }
    /// Like [`Self::spawn`], but replays only the changes after `after`, a
    /// cursor from an earlier lane whose catalog the caller still holds. The
    /// worker then reports [`Self::live`] instead of an invalidation when
    /// nothing changed.
    pub fn resume(
        source: CatalogSource,
        expected: CatalogIdentity,
        after: Option<u64>,
        wake: impl Fn() + Send + 'static,
    ) -> Result<Self, WorkerError> {
        let cancel = Arc::new(Cancellation::default());
        if let Ok(mut lanes) = LANES.lock() {
            lanes.retain(|lane| lane.strong_count() > 0);
            lanes.push(Arc::downgrade(&cancel));
        }
        let stop = cancel.clone();
        let mailbox: Mailbox = Arc::default();
        let output = mailbox.clone();
        let (finished, done) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("tmux-catalog-watch".into())
            .spawn(move || {
                let notify = |result: Result<(), CatalogWatchError>| {
                    let publish = if let Ok(mut slot) = output.lock() {
                        if stop.check().is_ok() {
                            match result {
                                Ok(()) => slot.changed = true,
                                Err(error) => {
                                    slot.failed.get_or_insert(error);
                                }
                            }
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if publish {
                        wake();
                    }
                };
                let woke = || wake();
                let pushed = |pushed: Pushed| {
                    let publish = output.lock().is_ok_and(|mut slot| {
                        let current = stop.check().is_ok();
                        if current {
                            slot.push(pushed);
                        }
                        current
                    });
                    if publish {
                        wake();
                    }
                };
                let lane = run(
                    &source,
                    &expected,
                    after,
                    &stop,
                    || notify(Ok(())),
                    woke,
                    pushed,
                );
                if let Err(error) = lane {
                    notify(Err(error));
                }
                stop.cancel();
                let _ = finished.send(());
            })
            .map_err(WorkerError::Spawn)?;
        Ok(Self {
            cancel,
            mailbox,
            finished: done,
        })
    }
    /// A pending change first, then the lane's end.
    pub fn poll(&self) -> Result<Option<Result<(), CatalogWatchError>>, WorkerError> {
        let mut notices = self.mailbox.lock().map_err(|_| WorkerError::Closed)?;
        // Servers or sessions changed, or the lane that would say so is gone:
        // the remembered server list is read again before its next use.
        if std::mem::take(&mut notices.changed) {
            super::servers::forget();
            return Ok(Some(Ok(())));
        }
        let failed = notices.failed.take();
        if failed.is_some() {
            super::servers::forget();
        }
        Ok(failed.map(Err))
    }
    /// The latest pushed catalog (card #979) and the lane sequence its read
    /// started at: it reflects every change up to there. Favicons resolved.
    pub fn take_catalog(&self) -> Option<(u64, FleetCatalog)> {
        let catalog = self.mailbox.lock().ok()?.catalog.take();
        if catalog.is_some() {
            // The server list in it may differ from the remembered one.
            super::servers::forget();
        }
        catalog
    }
    /// Pushed agent rows (card #979), the latest per session, oldest first.
    pub fn take_agents(&self) -> Vec<PushedAgents> {
        self.mailbox
            .lock()
            .map(|mut notices| std::mem::take(&mut notices.agents))
            .unwrap_or_default()
    }
    /// What the daemon granted this running lane.
    pub fn grant(&self) -> super::PushGrant {
        let running = self.cancel.check().is_ok();
        super::PushGrant {
            catalog: running && self.cancel.catalog.load(Ordering::Acquire),
            agents: running && self.cancel.agents.load(Ordering::Acquire),
            machines: false,
        }
    }
    /// Puts a pushed catalog in a detached worker's mailbox. For tests.
    #[doc(hidden)]
    pub fn push_catalog_detached(&self, read_start: u64, catalog: FleetCatalog) {
        if let Ok(mut notices) = self.mailbox.lock() {
            notices.push(Pushed::Catalog(read_start, catalog));
        }
    }
    /// Puts pushed agent rows in a detached worker's mailbox. For tests.
    #[doc(hidden)]
    pub fn push_agents_detached(&self, agents: PushedAgents) {
        if let Ok(mut notices) = self.mailbox.lock() {
            notices.push(Pushed::Agents(agents));
        }
    }
    /// Sets a detached lane's grant. For tests.
    #[doc(hidden)]
    pub fn grant_detached(&self, grant: super::PushGrant) {
        self.cancel.catalog.store(grant.catalog, Ordering::Release);
        self.cancel.agents.store(grant.agents, Ordering::Release);
    }
    /// True while this live lane is pushed fleet changes: registered servers,
    /// sessions and agents. Callers may then drop their own periodic reads.
    pub fn fleet_push(&self) -> bool {
        self.cancel.fleet_push.load(Ordering::Acquire) && self.cancel.check().is_ok()
    }
    /// The last sequence the lane has seen. A catalog read started after it
    /// reflects at least every change up to it.
    pub fn sequence(&self) -> u64 {
        self.cancel.sequence.load(Ordering::Acquire)
    }
    /// The lane passed its barrier and is still running.
    pub fn live(&self) -> bool {
        self.cancel.live.load(Ordering::Acquire) && self.cancel.check().is_ok()
    }
    /// The lane is open and its daemon answers: live, or without the
    /// acknowledgement that a daemon up to 2.9.33 keeps back while its tmux
    /// server does not run (#1095). It still sends changes then.
    pub fn settled(&self) -> bool {
        self.live()
            || (self.cancel.unacknowledged.load(Ordering::Acquire) && self.cancel.check().is_ok())
    }
    /// Sampled before a catalog read is submitted: a read started now reflects
    /// at least every change up to this sequence. `None` until the lane is
    /// live, when its sequence says nothing about the catalog yet.
    pub fn read_start(&self) -> Option<u64> {
        self.live().then(|| self.sequence())
    }
    /// A probe is waiting to be sent: [`Self::probe`] or [`probe_all`] asked.
    #[doc(hidden)]
    pub fn probing(&self) -> bool {
        self.cancel.probe.load(Ordering::Acquire)
    }
    /// A worker with no lane, at `sequence` and live, for callers' tests.
    /// [`probe_all`] reaches it, as it reaches a real lane.
    #[doc(hidden)]
    pub fn detached(sequence: u64) -> Self {
        let cancel = Arc::new(Cancellation::default());
        if let Ok(mut lanes) = LANES.lock() {
            lanes.retain(|lane| lane.strong_count() > 0);
            lanes.push(Arc::downgrade(&cancel));
        }
        cancel.sequence.store(sequence, Ordering::Release);
        cancel.live.store(true, Ordering::Release);
        let (_, finished) = mpsc::sync_channel(1);
        Self {
            cancel,
            mailbox: Arc::default(),
            finished,
        }
    }
    /// Puts a change, or the lane's end, in a detached worker's mailbox.
    #[doc(hidden)]
    pub fn report_detached(&self, lost: bool) {
        if let Ok(mut notices) = self.mailbox.lock() {
            notices.changed = !lost;
            notices.failed = lost.then_some(CatalogWatchError::Closed);
        }
    }
    /// Moves a detached worker's lane on, as a received change would.
    #[doc(hidden)]
    pub fn advance_detached(&self, sequence: u64) {
        self.cancel.sequence.store(sequence, Ordering::Release);
    }
    /// Ping now, once more after [`PROBE_LIMIT`] of silence, and end the lane
    /// if nothing at all comes back for [`PROBE_SILENCE`]: what [`probe_all`]
    /// does for every lane.
    pub fn probe(&self) {
        self.cancel.probe.store(true, Ordering::Release);
    }
    /// Makes a detached lane one without an acknowledgement.
    #[doc(hidden)]
    pub fn unacknowledged_detached(&self) {
        self.cancel.live.store(false, Ordering::Release);
        self.cancel.unacknowledged.store(true, Ordering::Release);
    }
    /// [`probe_all`] would reach this lane.
    #[cfg(test)]
    pub(super) fn registered(&self) -> bool {
        LANES.lock().is_ok_and(|lanes| {
            lanes
                .iter()
                .any(|lane| std::ptr::eq(lane.as_ptr(), Arc::as_ptr(&self.cancel)))
        })
    }
    /// Sets a detached lane's push state, as a daemon's acknowledgement would.
    #[doc(hidden)]
    pub fn push_detached(&self, push: bool) {
        self.cancel.fleet_push.store(push, Ordering::Release);
    }
    pub fn cancel(&self) {
        self.cancel.cancel();
        if let Ok(mut slot) = self.mailbox.lock() {
            *slot = Notices::default();
        }
    }
    /// Only a background owner may wait. Discovery has its own 15-second bound.
    pub fn shutdown(&self) -> Result<(), CatalogWatchError> {
        self.cancel();
        match self.finished.recv_timeout(Duration::from_secs(18)) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(CatalogWatchError::Timeout),
        }
    }
}
impl Drop for CatalogWatchWorker {
    fn drop(&mut self) {
        self.cancel();
    }
}
fn run(
    source: &CatalogSource,
    expected: &CatalogIdentity,
    after: Option<u64>,
    cancel: &Cancellation,
    changed: impl Fn(),
    woke: impl Fn(),
    pushed: impl Fn(Pushed),
) -> Result<(), CatalogWatchError> {
    cancel.check()?;
    let owner = source.discover(&cancel.stopped)?;
    let endpoint = owner.catalog_watch_endpoint()?;
    if endpoint.identity.instance_id != expected.instance_id
        || endpoint.identity.environment_id != expected.environment_id
    {
        return Err(super::Error::IdentityChanged.into());
    }
    let (mut socket, grant, silence) = open_events(
        &owner,
        &endpoint,
        super::PushGrant::CATALOG_LANE,
        |socket| cancel.install(socket),
        || cancel.check(),
    )?;
    cancel.catalog.store(grant.catalog, Ordering::Release);
    cancel.agents.store(grant.agents, Ordering::Release);
    let service_version = endpoint.identity.product_version.clone();
    let mut lane = match after {
        Some(after) => CatalogEvents::resume(endpoint.identity, after),
        None => CatalogEvents::new(endpoint.identity),
    }
    .granted(grant);
    // Card #979: a global change the pushed catalog has not covered yet,
    // through this sequence, since this instant.
    let mut dirty: Option<(u64, Instant)> = None;
    let mut favicons = super::push_wire::Favicons::default();
    let ready_deadline = Instant::now() + Duration::from_secs(5);
    let mut received = Instant::now();
    let mut ping = received;
    let mut refresh = received;
    // A probe's pings, until anything at all comes back.
    let mut probed: Option<Probing> = None;
    let mut waking_often = false;
    loop {
        cancel.check()?;
        let now = Instant::now();
        let probe_failed = probed
            .as_ref()
            .is_some_and(|probing| probing.dead(now, received));
        let late = !lane.ready() && now >= ready_deadline;
        if (late && !lane.greeted()) || now.duration_since(received) >= silence || probe_failed {
            return Err(CatalogWatchError::Timeout);
        }
        // The daemon runs but does not acknowledge (`settled`). The lane stays,
        // and the caller reads once: nothing was replayed to it.
        if late && !cancel.unacknowledged.swap(true, Ordering::AcqRel) {
            changed();
        }
        if cancel.probe.swap(false, Ordering::AcqRel) && probed.is_none() {
            socket.send(Message::Ping(Vec::new().into()))?;
            probed = Some(Probing::new(now));
            ping = now;
        }
        if probed
            .as_mut()
            .is_some_and(|probing| probing.retry(now, received))
        {
            socket.send(Message::Ping(Vec::new().into()))?;
            ping = now;
        }
        // Fleet push covers separately registered tmux owners. Only a daemon
        // without it keeps Home's bounded fallback; this never reconnects a
        // stopped lane.
        if lane.ready()
            && lane.needs_fallback()
            && now.duration_since(refresh) >= Duration::from_secs(5)
        {
            changed();
            refresh = now;
        }
        // No pushed catalog covered the change in time: read, as without
        // the grant.
        if dirty.is_some_and(|(_, since)| now.duration_since(since) >= DIRTY_LIMIT) {
            dirty = None;
            changed();
            refresh = now;
        }
        if now.duration_since(ping) >= Duration::from_secs(15) {
            socket.send(Message::Ping(Vec::new().into()))?;
            ping = now;
        }
        // While dirty, wake often enough to keep the limit; idle, once a second.
        if dirty.is_some() != waking_often {
            waking_often = dirty.is_some();
            socket.get_ref().set_read_timeout(Some(if waking_often {
                Duration::from_millis(100)
            } else {
                Duration::from_secs(1)
            }))?;
        }
        let message = match socket.read() {
            Ok(message) => message,
            Err(tungstenite::Error::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        received = Instant::now();
        probed = None;
        cancel.check()?;
        match message {
            Message::Text(text) => match lane.receive(text.as_bytes()).inspect(|_| {
                cancel.sequence.store(lane.sequence(), Ordering::Release);
                cancel.live.store(lane.ready(), Ordering::Release);
            })? {
                CatalogEventEffect::Subscribe { after_sequence } => socket.send(Message::Text(
                    CatalogEvents::subscription(after_sequence)?.into(),
                ))?,
                CatalogEventEffect::Invalidate => {
                    cancel
                        .fleet_push
                        .store(lane.ready() && !lane.needs_fallback(), Ordering::Release);
                    dirty = None;
                    changed();
                    refresh = Instant::now();
                }
                CatalogEventEffect::Dirty { sequence } => {
                    dirty = Some((
                        sequence,
                        dirty.map_or_else(Instant::now, |(_, since)| since),
                    ));
                }
                // Only a catalog read at or past the last change replaces the
                // caller's; an older one, or one nothing asked for, is dropped.
                CatalogEventEffect::Catalog {
                    read_start,
                    catalog,
                } => {
                    if dirty.is_some_and(|(through, _)| read_start >= through) {
                        dirty = None;
                        let resolved =
                            catalog
                                .ok_or(super::Error::ResourceFormat)
                                .and_then(|fleet| {
                                    favicons.resolve(*fleet, |scope| {
                                        owner.pushed_sessions(scope, cancel.stopped.clone())
                                    })
                                });
                        cancel.check()?;
                        match resolved {
                            Ok((servers, sessions)) => pushed(Pushed::Catalog(
                                read_start,
                                FleetCatalog {
                                    identity: expected.clone(),
                                    service_version: Some(service_version.clone()),
                                    servers,
                                    sessions,
                                },
                            )),
                            // `null`, or a favicon read failed: read it all.
                            Err(_) => {
                                changed();
                                refresh = Instant::now();
                            }
                        }
                    }
                }
                CatalogEventEffect::Agents(agents) => pushed(Pushed::Agents(*agents)),
                CatalogEventEffect::Resumed => {
                    cancel
                        .fleet_push
                        .store(!lane.needs_fallback(), Ordering::Release);
                    if cancel.unacknowledged.load(Ordering::Acquire) {
                        // Reads since then had no cursor: read once more.
                        changed();
                    } else {
                        woke();
                    }
                }
                CatalogEventEffect::Unchanged => {}
            },
            Message::Ping(_) => socket.flush()?,
            Message::Pong(_) => {}
            Message::Close(_) => return Err(CatalogWatchError::Closed),
            _ => return Err(super::CatalogEventError::Frame.into()),
        }
    }
}
/// An authenticated `/ws/events?mode=semantic` socket that asked for `ask`:
/// the socket, what the daemon granted of it, and how long silence may last.
/// `install` registers the connected socket for cancellation before any
/// credential is sent on it.
pub(super) fn open_events(
    owner: &super::owner::Owner,
    endpoint: &super::CatalogWatchEndpoint,
    ask: super::PushGrant,
    install: impl FnOnce(&TcpStream) -> Result<(), CatalogWatchError>,
    check: impl Fn() -> Result<(), CatalogWatchError>,
) -> Result<(Events, super::PushGrant, Duration), CatalogWatchError> {
    let socket = TcpStream::connect_timeout(&endpoint.address, Duration::from_millis(2500))?;
    install(&socket)?;
    socket.set_nodelay(true)?;
    crate::tmux_ssh::verify_socket_identity(&socket, &endpoint.peer, Duration::from_millis(2500))?;
    check()?;
    owner.check_watch_owner()?;
    // The proof and credential-bearing upgrade share the exact owned socket.
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(Duration::from_millis(2500)))?;
    socket.set_write_timeout(Some(Duration::from_millis(2500)))?;
    // Card #979: an older daemon reads only `mode` and grants nothing.
    let mut request = format!(
        "ws://{}/ws/events?mode=semantic&push={}",
        endpoint.address,
        ask.query()
    )
    .into_client_request()?;
    request
        .headers_mut()
        .insert("Authorization", endpoint.authorization.clone());
    let config = WebSocketConfig::default()
        .max_message_size(Some(64 * 1024))
        .max_frame_size(Some(64 * 1024))
        .write_buffer_size(0)
        .max_write_buffer_size(8192);
    let (socket, response) = tungstenite::client::client_with_config(request, socket, Some(config))
        .map_err(|error| match error {
            tungstenite::HandshakeError::Failure(error) => CatalogWatchError::from(error),
            tungstenite::HandshakeError::Interrupted(_) => CatalogWatchError::Timeout,
        })?;
    socket
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(1)))?;
    // A daemon that advertises its heartbeat pings by itself: its own limit
    // applies. Any other daemon is judged by the pongs to this lane's pings.
    let silence = crate::tmux_heartbeat::Heartbeat::advertised(&response)
        .map_or(UNANSWERED, |heartbeat| heartbeat.silence());
    Ok((socket, ask.granted(&response), silence))
}
pub(super) type Events = tungstenite::WebSocket<TcpStream>;
/// A pushed catalog waits this long for the change it must cover before the
/// lane reads instead (card #979).
const DIRTY_LIMIT: Duration = Duration::from_secs(2);
/// What a granted lane hands its owner besides change notices.
enum Pushed {
    Catalog(u64, FleetCatalog),
    Agents(PushedAgents),
}
/// Three of this lane's own pings (one every 15 s) without any frame back.
const UNANSWERED: Duration = Duration::from_secs(45);
/// A probe's ping with nothing back for this long is sent once more: one
/// missed probe is retried before the link counts as dead (card #886).
const PROBE_LIMIT: Duration = Duration::from_secs(5);
/// A probed link is dead only after this long with nothing at all back: a
/// slow link is not a dead one (card #886). Before, a probe that heard
/// nothing in [`PROBE_LIMIT`] ended the lane, and on a slow or busy link a
/// wake or a network change made a healthy machine show "Reconnecting…".
const PROBE_SILENCE: Duration = Duration::from_secs(15);
/// A probe of the lane: its first ping, and whether the one retry went out.
#[derive(Debug)]
struct Probing {
    at: Instant,
    retried: bool,
}
impl Probing {
    fn new(at: Instant) -> Self {
        Self { at, retried: false }
    }
    /// Whether to send the retry now: the first ping waited [`PROBE_LIMIT`]
    /// and nothing at all came back meanwhile. Only once per probe.
    fn retry(&mut self, now: Instant, received: Instant) -> bool {
        let due = !self.retried
            && now.saturating_duration_since(self.at) >= PROBE_LIMIT
            && now.saturating_duration_since(received) >= PROBE_LIMIT;
        self.retried |= due;
        due
    }
    /// The link is dead: the probe and its retry heard nothing at all for
    /// [`PROBE_SILENCE`].
    fn dead(&self, now: Instant, received: Instant) -> bool {
        self.retried
            && now.saturating_duration_since(self.at) >= PROBE_SILENCE
            && now.saturating_duration_since(received) >= PROBE_SILENCE
    }
}
#[cfg(all(test, unix))]
#[path = "catalog_watch_tests.rs"]
mod tests;
