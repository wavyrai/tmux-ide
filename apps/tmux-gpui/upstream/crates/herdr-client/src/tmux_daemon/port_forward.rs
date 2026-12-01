//! Dev-server port forwarding (#899): "forward port N from this machine".
//!
//! One forwarded port listens on both loopbacks, `127.0.0.1` and `[::1]`, and
//! nowhere else: `localhost` on the Mac tries `[::1]` first, so a port held on
//! either one (or on a wildcard) by anyone else is not used. Each TCP
//! connection a browser makes to it rides its own WebSocket to the daemon's
//! `/api/v2/port?port=N`, through the machine's existing daemon forward and
//! with the owner bearer the bridge uses. The daemon dials only its own
//! loopback. The remote port is fixed when the forward opens; nothing a client
//! sends can change where its bytes go.
use super::{CatalogSource, Error, owner::Owner};
use std::{
    net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig};

pub use super::port_forward_peer::{LsofPeerOwner, PeerOwner};

const CAPABILITY_PATH: &str = "api/v2/capabilities?portForward=1";
const PATH: &str = "/api/v2/port";
const SUBPROTOCOL: &str = "tmux-ide-port-v1";
const VERSION: u64 = 1;
/// The daemon caps a frame at 1 MiB; the app sends at most 64 KiB.
const MAX_FRAME_BYTES: usize = 1 << 20;

/// Forwards one machine may have open at once.
pub const MAX_FORWARDS_PER_MACHINE: usize = 8;
/// Open connections one forward carries at once.
pub const MAX_CONNECTIONS_PER_FORWARD: usize = 64;
/// New connections one forward accepts per second (a token bucket of this size).
pub const MAX_NEW_PER_SECOND: u32 = 32;

#[derive(Debug, thiserror::Error)]
pub enum PortForwardError {
    #[error("the machine can't be reached")]
    Unreachable(#[from] Error),
    #[error("this machine's daemon doesn't offer port forwarding")]
    Unsupported,
    #[error("port {0} is not a port number from 1 to 65535")]
    InvalidPort(u32),
    #[error("port {remote} is already forwarded to localhost:{local}")]
    AlreadyForwarded { remote: u16, local: u16 },
    #[error("this machine already has {MAX_FORWARDS_PER_MACHINE} forwarded ports")]
    TooMany,
    #[error("no local port could be opened")]
    Listen(#[source] std::io::Error),
}

/// Where a forward stands, as the header shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ForwardState {
    Open {
        connections: usize,
    },
    /// A new connection found the machine unreachable; the listener is closed.
    Unreachable,
    /// Closed by the app (stop, window closed, quit).
    Closed,
}

/// The rules a forward applies to its clients. Tests replace the owner check.
#[derive(Clone)]
pub struct ForwardPolicy {
    pub peer_owner: Arc<dyn PeerOwner>,
    pub max_connections: usize,
    pub max_new_per_second: u32,
}

impl Default for ForwardPolicy {
    fn default() -> Self {
        Self {
            peer_owner: Arc::new(LsofPeerOwner::default()),
            max_connections: MAX_CONNECTIONS_PER_FORWARD,
            max_new_per_second: MAX_NEW_PER_SECOND,
        }
    }
}

struct Shared {
    machine: String,
    remote_port: u16,
    local_port: u16,
    /// The forward holds `[::1]` as well as `127.0.0.1`.
    both: bool,
    stopped: AtomicBool,
    unreachable: AtomicBool,
    connections: AtomicUsize,
    /// Both ends of every live connection, so closing the forward ends them.
    sockets: Mutex<Vec<(u64, TcpStream)>>,
}

impl Shared {
    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(mut sockets) = self.sockets.lock() {
            for (_, socket) in sockets.drain(..) {
                let _ = socket.shutdown(Shutdown::Both);
            }
        }
    }
    fn live(&self) -> bool {
        !self.stopped.load(Ordering::Acquire)
    }
}

/// Every open forward, by machine, for the per-machine cap and duplicates.
static FORWARDS: Mutex<Vec<Weak<Shared>>> = Mutex::new(Vec::new());

/// One forwarded port. Dropping it closes the listener and every connection.
pub struct PortForward {
    shared: Arc<Shared>,
}

impl PortForward {
    /// Checks that the machine's daemon offers port forwarding, then opens a
    /// listener on `127.0.0.1:<remote_port>`, or on a free port when that one
    /// is taken. Blocks for up to the discovery deadline: call it on a
    /// background worker, never the UI thread.
    pub fn open(
        source: CatalogSource,
        remote_port: u32,
        policy: ForwardPolicy,
    ) -> Result<Self, PortForwardError> {
        let remote = u16::try_from(remote_port)
            .ok()
            .filter(|port| *port != 0)
            .ok_or(PortForwardError::InvalidPort(remote_port))?;
        let machine = source.machine_key();
        check_room(&machine, remote)?;
        let owner = source.discover(&Arc::new(AtomicBool::new(false)))?;
        if !offers_port_forward(&owner.post_resource(CAPABILITY_PATH, b"{}")?) {
            return Err(PortForwardError::Unsupported);
        }
        let listeners = bind(remote).map_err(PortForwardError::Listen)?;
        let local_port = listeners.port;
        let both = listeners.v6.is_some();
        let shared = Arc::new(Shared {
            machine,
            remote_port: remote,
            local_port,
            both,
            stopped: AtomicBool::new(false),
            unreachable: AtomicBool::new(false),
            connections: AtomicUsize::new(0),
            sockets: Mutex::new(Vec::new()),
        });
        {
            let mut forwards = FORWARDS.lock().map_err(|_| PortForwardError::TooMany)?;
            forwards.retain(|forward| forward.upgrade().is_some_and(|f| f.live()));
            // Another open for this machine may have raced this one.
            room(&forwards, &shared.machine, remote)?;
            forwards.push(Arc::downgrade(&shared));
        }
        let accept = shared.clone();
        thread::Builder::new()
            .name("tmux-port-forward".into())
            .spawn(move || serve(listeners, &source, &accept, &policy))
            .map_err(PortForwardError::Listen)?;
        Ok(Self { shared })
    }
    pub fn remote_port(&self) -> u16 {
        self.shared.remote_port
    }
    pub fn local_port(&self) -> u16 {
        self.shared.local_port
    }
    /// What the browser types: `localhost:P` when both loopbacks are this
    /// forward's, `127.0.0.1:P` on a Mac without an IPv6 loopback.
    pub fn local_address(&self) -> String {
        let host = if self.shared.both {
            "localhost"
        } else {
            "127.0.0.1"
        };
        format!("{host}:{}", self.shared.local_port)
    }
    pub fn state(&self) -> ForwardState {
        if self.shared.unreachable.load(Ordering::Acquire) {
            ForwardState::Unreachable
        } else if !self.shared.live() {
            ForwardState::Closed
        } else {
            ForwardState::Open {
                connections: self.shared.connections.load(Ordering::Acquire),
            }
        }
    }
    /// Closes the listener and every connection. Idempotent.
    pub fn close(&self) {
        self.shared.stop();
    }
}

impl Drop for PortForward {
    fn drop(&mut self) {
        self.close();
    }
}

fn check_room(machine: &str, remote: u16) -> Result<(), PortForwardError> {
    let forwards = FORWARDS.lock().map_err(|_| PortForwardError::TooMany)?;
    room(&forwards, machine, remote)
}

/// Whether `machine` may open a forward of `remote`: one per port, and at
/// most [`MAX_FORWARDS_PER_MACHINE`].
fn room(forwards: &[Weak<Shared>], machine: &str, remote: u16) -> Result<(), PortForwardError> {
    let open: Vec<_> = forwards
        .iter()
        .filter_map(Weak::upgrade)
        .filter(|f| f.live() && f.machine == machine)
        .collect();
    if let Some(same) = open.iter().find(|f| f.remote_port == remote) {
        return Err(PortForwardError::AlreadyForwarded {
            remote,
            local: same.local_port,
        });
    }
    if open.len() >= MAX_FORWARDS_PER_MACHINE {
        return Err(PortForwardError::TooMany);
    }
    Ok(())
}

/// A forward's listeners: `127.0.0.1:port` and, where the Mac has one,
/// `[::1]:port`. Both nonblocking.
pub(super) struct Listeners {
    pub(super) port: u16,
    pub(super) v4: TcpListener,
    pub(super) v6: Option<TcpListener>,
}

/// How long a connection waits before it asks for the machine a second time.
const REDISCOVER_AFTER: Duration = Duration::from_millis(500);
/// How long a probe waits for an existing listener to answer on loopback.
const PROBE: Duration = Duration::from_millis(200);
/// Free ports tried after the remote port's own number is taken.
const FALLBACK_TRIES: usize = 16;

/// The same port number on the Mac when it is free on both loopbacks, so
/// `localhost:3000` keeps its origin; otherwise a port free on both. Never
/// anything but loopback.
pub(super) fn bind(remote: u16) -> std::io::Result<Listeners> {
    if let Some(listeners) = claim(remote)? {
        return Ok(listeners);
    }
    for _ in 0..FALLBACK_TRIES {
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?
            .local_addr()?
            .port();
        if let Some(listeners) = claim(port)? {
            return Ok(listeners);
        }
    }
    Err(std::io::ErrorKind::AddrInUse.into())
}

/// Both loopbacks of `port`, or `None` when anything already answers there.
/// A listener on `[::1]`, `[::]`, `127.0.0.1` or `0.0.0.0` answers a connect
/// to one of the two; std's listeners set `SO_REUSEADDR`, so a bind alone
/// would succeed beside a wildcard listener and share the port with it.
fn claim(port: u16) -> std::io::Result<Option<Listeners>> {
    let v4_address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let v6_address = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    if [v4_address, v6_address]
        .iter()
        .any(|address| TcpStream::connect_timeout(address, PROBE).is_ok())
    {
        return Ok(None);
    }
    let Ok(v4) = TcpListener::bind(v4_address) else {
        return Ok(None);
    };
    let v6 = match TcpListener::bind(v6_address) {
        Ok(v6) => Some(v6),
        // No IPv6 loopback: `localhost` is 127.0.0.1 alone.
        Err(error) if error.kind() == std::io::ErrorKind::AddrNotAvailable => None,
        Err(_) => return Ok(None),
    };
    v4.set_nonblocking(true)?;
    if let Some(v6) = &v6 {
        v6.set_nonblocking(true)?;
    }
    Ok(Some(Listeners { port, v4, v6 }))
}

/// True when the capabilities answer offers port forwarding v1.
pub(super) fn offers_port_forward(bytes: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct Response {
        status: String,
        capabilities: Capabilities,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Capabilities {
        #[serde(default)]
        port_forward: Option<Offer>,
    }
    #[derive(serde::Deserialize)]
    struct Offer {
        version: u64,
        path: String,
    }
    serde_json::from_slice::<Response>(bytes).is_ok_and(|response| {
        response.status == "ok"
            && response
                .capabilities
                .port_forward
                .is_some_and(|offer| offer.version == VERSION && offer.path == PATH)
    })
}

/// New connections allowed per second, refilled continuously.
struct Bucket {
    tokens: f64,
    rate: f64,
    at: Instant,
}
impl Bucket {
    fn new(rate: u32) -> Self {
        Self {
            tokens: f64::from(rate),
            rate: f64::from(rate),
            at: Instant::now(),
        }
    }
    fn take(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.at).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.rate).min(self.rate);
        self.at = now;
        if self.tokens >= 1. {
            self.tokens -= 1.;
            true
        } else {
            false
        }
    }
}

fn serve(
    listeners: Listeners,
    source: &CatalogSource,
    shared: &Arc<Shared>,
    policy: &ForwardPolicy,
) {
    let mut bucket = Bucket::new(policy.max_new_per_second);
    let mut next_id = 0u64;
    while shared.live() {
        let accepted = std::iter::once(&listeners.v4)
            .chain(listeners.v6.as_ref())
            .find_map(|listener| listener.accept().ok());
        let Some((client, peer)) = accepted else {
            thread::sleep(Duration::from_millis(20));
            continue;
        };
        if client.set_nonblocking(false).is_err() {
            continue;
        }
        // Over a limit, the connection closes at once: a page hammering the
        // port can't queue WebSockets or owner checks.
        if shared.connections.load(Ordering::Acquire) >= policy.max_connections
            || !bucket.take(Instant::now())
        {
            drop(client);
            continue;
        }
        let Ok(local) = client.local_addr() else {
            continue;
        };
        next_id += 1;
        let id = next_id;
        shared.connections.fetch_add(1, Ordering::AcqRel);
        let (source, shared_conn, owner) =
            (source.clone(), shared.clone(), policy.peer_owner.clone());
        let spawned = thread::Builder::new()
            .name("tmux-port-forward-conn".into())
            .spawn(move || {
                connection(client, peer, local, id, &source, &shared_conn, &*owner);
                if let Ok(mut sockets) = shared_conn.sockets.lock() {
                    sockets.retain(|(known, _)| *known != id);
                }
                shared_conn.connections.fetch_sub(1, Ordering::AcqRel);
            });
        if spawned.is_err() {
            shared.connections.fetch_sub(1, Ordering::AcqRel);
        }
    }
    drop(listeners);
    shared.stop();
}

fn track(shared: &Shared, id: u64, socket: &TcpStream) -> bool {
    let Ok(mut sockets) = shared.sockets.lock() else {
        return false;
    };
    if !shared.live() {
        return false;
    }
    if let Ok(clone) = socket.try_clone() {
        sockets.push((id, clone));
    }
    true
}

fn connection(
    mut client: TcpStream,
    peer: SocketAddr,
    local: SocketAddr,
    id: u64,
    source: &CatalogSource,
    shared: &Shared,
    owner: &dyn PeerOwner,
) {
    if !track(shared, id, &client) || !owner.is_own(peer, local) {
        return;
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    // A route being replaced (a wake probe, a refresh) fails one discovery;
    // only a second failure, a moment later, means the machine is gone.
    let daemon = match source.discover(&cancelled).or_else(|_| {
        thread::sleep(REDISCOVER_AFTER);
        source.discover(&cancelled)
    }) {
        Ok(daemon) => daemon,
        Err(_) => {
            // The machine is gone: the forward closes and says so.
            shared.unreachable.store(true, Ordering::Release);
            shared.stop();
            return;
        }
    };
    let Ok(mut ws) = dial(&daemon, shared.remote_port) else {
        return;
    };
    if !track(shared, id, ws.get_ref()) {
        return;
    }
    if client.set_nonblocking(true).is_err() || ws.get_mut().set_nonblocking(true).is_err() {
        return;
    }
    super::port_forward_pump::pump(&mut client, &mut ws, &shared.stopped);
}

/// One WebSocket to the daemon's port route, on an identity-proven socket.
fn dial(owner: &Owner, port: u16) -> Result<tungstenite::WebSocket<TcpStream>, ()> {
    let endpoint = owner.catalog_watch_endpoint().map_err(|_| ())?;
    let socket = TcpStream::connect_timeout(&endpoint.address, Duration::from_millis(2500))
        .map_err(|_| ())?;
    socket.set_nodelay(true).map_err(|_| ())?;
    crate::tmux_ssh::verify_socket_identity(&socket, &endpoint.peer, Duration::from_millis(2500))
        .map_err(|_| ())?;
    owner.check_watch_owner().map_err(|_| ())?;
    socket.set_nonblocking(false).map_err(|_| ())?;
    // The daemon dials the target before it answers the upgrade.
    socket
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| ())?;
    socket
        .set_write_timeout(Some(Duration::from_millis(2500)))
        .map_err(|_| ())?;
    let mut request = format!("ws://{}{PATH}?port={port}", endpoint.address)
        .into_client_request()
        .map_err(|_| ())?;
    let headers = request.headers_mut();
    headers.insert("Authorization", endpoint.authorization);
    headers.insert(
        "Sec-WebSocket-Protocol",
        tungstenite::http::HeaderValue::from_static(SUBPROTOCOL),
    );
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES))
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_FRAME_BYTES);
    let (ws, _) =
        tungstenite::client::client_with_config(request, socket, Some(config)).map_err(|_| ())?;
    ws.get_ref().set_read_timeout(None).map_err(|_| ())?;
    ws.get_ref().set_write_timeout(None).map_err(|_| ())?;
    Ok(ws)
}

#[cfg(all(test, unix))]
#[path = "port_forward_tests.rs"]
mod tests;
