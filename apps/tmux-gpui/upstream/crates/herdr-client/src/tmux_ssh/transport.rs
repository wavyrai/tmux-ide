//! Worker-owned remote route: discovery, forward lifetime and authenticated HTTP.
//! A replacement route is explicit; no remote daemon bootstrap or action replay.
use super::{
    ConnectionError, DiscoveryError, Notice, RemoteDescriptor, SshTarget, Tunnel, TunnelError,
    VerifiedConnection,
    discovery::{Diagnostics, discover_observed},
    notice::Evidence,
};
use std::{
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, thiserror::Error)]
pub enum TransportError {
    #[error(transparent)]
    Discovery(#[from] DiscoveryError),
    #[error(transparent)]
    Tunnel(#[from] TunnelError),
    #[error(transparent)]
    Connection(#[from] ConnectionError),
    #[error("SSH connection was cancelled")]
    Cancelled,
    #[error("SSH connection deadline expired")]
    Timeout,
    /// Any of the others, with what ssh and the machine said about it (#936).
    #[error("{error}")]
    Explained {
        #[source]
        error: Box<TransportError>,
        notice: Notice,
    },
}
impl TransportError {
    /// The failure itself, without its notice. Match on this one.
    pub fn cause(&self) -> &Self {
        match self {
            Self::Explained { error, .. } => error.cause(),
            other => other,
        }
    }
    pub fn notice(&self) -> Option<&Notice> {
        match self {
            Self::Explained { notice, .. } => Some(notice),
            _ => None,
        }
    }
}
/// The whole of `RemoteTransport::proven`: identity read and request.
pub(crate) const PROOF_LIMIT: Duration = Duration::from_millis(2500);
/// Keep on the catalog worker, not a GPUI entity. Dropping the route closes its
/// HTTP pool and asynchronously retires its tunnel. Remote processes stay alive.
pub struct RemoteTransport {
    connection: Mutex<Option<VerifiedConnection>>,
    descriptor: Arc<RemoteDescriptor>,
    tunnel: Arc<Tunnel>,
    generation: uuid::Uuid,
}
impl RemoteTransport {
    pub fn connect(
        target: &SshTarget,
        expected_environment: Option<&str>,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> Result<Self, TransportError> {
        check(cancelled, deadline)?;
        let mut evidence = Evidence::default();
        Self::connect_observed(
            target,
            expected_environment,
            cancelled,
            deadline,
            &mut evidence,
        )
        .map_err(|error| evidence.explain(target, error, cancelled))
    }
    fn connect_observed(
        target: &SshTarget,
        expected_environment: Option<&str>,
        cancelled: &AtomicBool,
        deadline: Instant,
        evidence: &mut Evidence,
    ) -> Result<Self, TransportError> {
        let mut diagnostics = Diagnostics::default();
        let descriptor = discover_observed(
            target,
            expected_environment,
            cancelled,
            deadline,
            &mut diagnostics,
        );
        evidence.stderr.push(diagnostics.tail().to_vec());
        let descriptor = Arc::new(descriptor?);
        evidence.descriptor = Some(descriptor.clone());
        check(cancelled, deadline)?;
        let tunnel = Tunnel::spawn(target, &descriptor)?;
        let diagnostics = tunnel.diagnostics();
        let connected = Self::finish_connect(tunnel, descriptor, cancelled, deadline);
        if connected.is_err() {
            let said = diagnostics.lock().unwrap_or_else(PoisonError::into_inner);
            evidence.stderr.push(said.tail().to_vec());
        }
        connected
    }
    fn finish_connect(
        tunnel: Tunnel,
        descriptor: Arc<RemoteDescriptor>,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> Result<Self, TransportError> {
        let result = (|| loop {
            check(cancelled, deadline)?;
            tunnel.check()?;
            let timeout = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(2500));
            let result =
                VerifiedConnection::connect_shared(tunnel.port(), descriptor.clone(), timeout);
            check(cancelled, deadline)?;
            tunnel.check()?;
            match result {
                Ok(connection) => return Ok(connection),
                // Startup may precede SSH's listener. Every attempt still starts
                // without credentials and must prove identity on its own socket.
                Err(ConnectionError::Network(_)) => thread::sleep(
                    Duration::from_millis(20)
                        .min(deadline.saturating_duration_since(Instant::now())),
                ),
                Err(error) => return Err(error.into()),
            }
        })();
        match result {
            Ok(connection) => Ok(Self {
                connection: Mutex::new(Some(connection)),
                descriptor,
                tunnel: Arc::new(tunnel),
                generation: uuid::Uuid::new_v4(),
            }),
            Err(error) => {
                tunnel.shutdown()?;
                Err(error)
            }
        }
    }
    #[cfg(any(test, feature = "test-route"))]
    pub(crate) fn fixture(port: u16, descriptor: RemoteDescriptor) -> Result<Self, TransportError> {
        let mut command = std::process::Command::new("/bin/sleep");
        command.arg("60");
        let tunnel = Tunnel::spawn_command(command, port)?;
        Self::finish_connect(
            tunnel,
            Arc::new(descriptor),
            &AtomicBool::new(false),
            Instant::now() + Duration::from_secs(3),
        )
    }
    #[cfg(test)]
    pub(crate) fn shutdown_fixture(self) -> Result<(), TunnelError> {
        drop(self.connection);
        Arc::try_unwrap(self.tunnel)
            .map_err(|_| TunnelError::Worker)?
            .shutdown()
    }
    pub(crate) fn catalog_watch_endpoint(
        &self,
    ) -> Result<crate::tmux_daemon::CatalogWatchEndpoint, TransportError> {
        self.tunnel.check()?;
        let mut authorization =
            tungstenite::http::HeaderValue::from_str(&self.descriptor.authorization())
                .map_err(|_| ConnectionError::Path)?;
        authorization.set_sensitive(true);
        Ok(crate::tmux_daemon::CatalogWatchEndpoint {
            address: std::net::SocketAddr::from(([127, 0, 0, 1], self.tunnel.port())),
            peer: self.descriptor.peer_identity(),
            identity: self.descriptor.catalog_identity(),
            authorization,
        })
    }
    pub(crate) fn capability_route(
        &self,
    ) -> Result<(url::Url, u16, super::PeerIdentity), TransportError> {
        self.tunnel.check()?;
        let origin = url::Url::parse(&format!("http://{}/", self.descriptor.forward_target()))
            .map_err(|_| ConnectionError::Path)?;
        Ok((origin, self.tunnel.port(), self.descriptor.peer_identity()))
    }
    /// Independent HTTP lane on the same SSH owner/generation. Slow metadata
    /// requests cannot hold the foreground lane's connection lock.
    pub(crate) fn fork(&self) -> Result<Self, TransportError> {
        self.tunnel.check()?;
        // Reuse an idle proof connection when available; never wait for another
        // lane's in-flight request just to create a foreground lane.
        let connection = match self.connection.try_lock() {
            Ok(mut slot) => slot.take(),
            Err(std::sync::TryLockError::WouldBlock) => None,
            Err(std::sync::TryLockError::Poisoned(_)) => return Err(TunnelError::Worker.into()),
        };
        Ok(Self {
            connection: Mutex::new(connection),
            descriptor: self.descriptor.clone(),
            tunnel: self.tunnel.clone(),
            generation: self.generation,
        })
    }
    pub(crate) fn instance_id(&self) -> &str {
        self.descriptor.instance_id()
    }
    pub(crate) fn environment_id(&self) -> Option<&str> {
        self.descriptor.environment_id()
    }
    pub(crate) fn product_version(&self) -> &str {
        self.descriptor.product_version()
    }
    pub fn generation(&self) -> uuid::Uuid {
        self.generation
    }
    /// Whether the forward still runs. A false answer is final for this
    /// route; a true one proves nothing about the daemon behind it.
    pub(crate) fn forwarding(&self) -> bool {
        self.tunnel.check().is_ok()
    }
    pub(crate) fn shutdown_owned(&self) -> Result<(), TransportError> {
        self.tunnel.retire();
        self.tunnel.wait_closed(Duration::from_secs(3))?;
        Ok(())
    }
    pub fn retire(&self) {
        self.tunnel.retire();
    }
    /// Whether the route still reaches the same daemon. A request through
    /// the forward on an identity-proven connection must succeed, which a
    /// restarted or replaced daemon (new instance and token) fails. A running
    /// ssh alone proves nothing (review of 01c1de50).
    ///
    /// One bound for the whole probe (`PROOF_LIMIT`): the identity read of a
    /// new connection and the request share it (review of dc0cbf7c).
    ///
    /// A probe that hears nothing within the bound while ssh still runs is
    /// [`Probe::Silent`]: a slow link or a busy daemon, not a dead route
    /// (card #886). Only an exited ssh, a refused or closed connection, or an
    /// answer that is an error is [`Probe::Failed`].
    pub(crate) fn probe(&self) -> Probe {
        self.probe_within(PROOF_LIMIT)
    }
    /// [`Self::probe`] with its own bound: a wake probe waits 15 s for any
    /// answer before it counts a miss.
    pub(crate) fn probe_within(&self, limit: Duration) -> Probe {
        let deadline = Instant::now() + limit;
        if self.tunnel.check().is_err() {
            return Probe::Failed;
        }
        match self.request_until(deadline, |connection, left| {
            connection.capabilities_within(left)
        }) {
            Ok(_) => Probe::Answered,
            Err(error) if silent(&error) && self.tunnel.check().is_ok() => Probe::Silent,
            Err(_) => Probe::Failed,
        }
    }
    pub fn capabilities(&self, cancelled: &AtomicBool) -> Result<Vec<u8>, TransportError> {
        if cancelled.load(Ordering::Acquire) {
            return Err(TransportError::Cancelled);
        }
        let result = self.request(VerifiedConnection::capabilities);
        if cancelled.load(Ordering::Acquire) {
            return Err(TransportError::Cancelled);
        }
        result
    }
    fn request(
        &self,
        action: impl Fn(&VerifiedConnection) -> Result<Vec<u8>, ConnectionError>,
    ) -> Result<Vec<u8>, TransportError> {
        self.request_with(
            Duration::from_millis(2500),
            |connection, _| action(connection),
            None,
        )
    }
    /// `request`, but a new connection's identity read and the action share
    /// one deadline: the action gets what is left of it.
    fn request_until(
        &self,
        deadline: Instant,
        action: impl Fn(&VerifiedConnection, Duration) -> Result<Vec<u8>, ConnectionError>,
    ) -> Result<Vec<u8>, TransportError> {
        let left = deadline.saturating_duration_since(Instant::now());
        self.request_with(left, action, Some(deadline))
    }
    fn request_with(
        &self,
        connect_timeout: Duration,
        action: impl Fn(&VerifiedConnection, Duration) -> Result<Vec<u8>, ConnectionError>,
        deadline: Option<Instant>,
    ) -> Result<Vec<u8>, TransportError> {
        self.tunnel.check()?;
        let mut slot = self.connection.lock().map_err(|_| TunnelError::Worker)?;
        let mut connection = match slot.take() {
            Some(connection) => connection,
            None => VerifiedConnection::connect_shared(
                self.tunnel.port(),
                self.descriptor.clone(),
                connect_timeout,
            )?,
        };
        self.tunnel.check()?;
        let left = deadline.map_or(Duration::from_millis(2500), |deadline| {
            deadline.saturating_duration_since(Instant::now())
        });
        let mut result = action(&connection, left);
        if result.is_err() && connection.closed_before_send() {
            // The daemon closed the idle socket and nothing was sent: prove a
            // new connection and send the request on it, once (attach-rtt).
            self.tunnel.check()?;
            let left = deadline.map_or(connect_timeout, |deadline| {
                deadline.saturating_duration_since(Instant::now())
            });
            connection = VerifiedConnection::connect_shared(
                self.tunnel.port(),
                self.descriptor.clone(),
                left,
            )?;
            self.tunnel.check()?;
            let left = deadline.map_or(Duration::from_millis(2500), |deadline| {
                deadline.saturating_duration_since(Instant::now())
            });
            result = action(&connection, left);
        }
        self.tunnel.check()?;
        // Never replay a failed request. A later explicit operation may establish
        // a new identity-proven connection, while retaining this tunnel generation.
        if result.is_ok() {
            *slot = Some(connection);
        }
        Ok(result?)
    }
    pub(crate) fn get_resource(&self, path: &str) -> Result<Vec<u8>, TransportError> {
        self.request(|connection| connection.get_resource(path))
    }
    pub(crate) fn post_resource(
        &self,
        path: &str,
        body: &[u8],
        headers: &[(&str, &str)],
        timeout: Duration,
    ) -> Result<Vec<u8>, TransportError> {
        self.request(|connection| connection.post_resource(path, body, headers, timeout))
    }
}
/// What [`RemoteTransport::probe`] heard from the daemon behind the forward.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Probe {
    /// The daemon answered on an identity-proven connection.
    Answered,
    /// Nothing came back within the bound, and ssh still runs: slow, not dead.
    Silent,
    /// ssh exited, the connection was refused or closed, the identity did not
    /// match, or the daemon answered with an error.
    Failed,
}
/// The probe's bound ran out with no answer: no byte, no close, no refusal.
fn silent(error: &TransportError) -> bool {
    let TransportError::Connection(ConnectionError::Network(error)) = error else {
        return matches!(error, TransportError::Timeout);
    };
    match error {
        ureq::Error::Timeout(_) => true,
        ureq::Error::Io(error) => matches!(
            error.kind(),
            std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
        ),
        _ => false,
    }
}
fn check(cancelled: &AtomicBool, deadline: Instant) -> Result<(), TransportError> {
    if cancelled.load(Ordering::Acquire) {
        return Err(TransportError::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(TransportError::Timeout);
    }
    Ok(())
}
#[cfg(test)]
#[path = "transport_tests.rs"]
mod tests;
