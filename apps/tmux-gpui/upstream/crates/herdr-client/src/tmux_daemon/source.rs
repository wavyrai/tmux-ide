#[cfg(unix)]
use super::route::Route;
use super::{Error, LocalDaemon, owner::Owner};
use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
};
#[cfg(unix)]
use std::{
    sync::{TryLockError, atomic::Ordering},
    time::{Duration, Instant},
};
/// What a machine's daemon lets this app do there. It comes with the machine,
/// not with the way to it: one kind of way may lead to either.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Grant {
    /// Everything this app offers, as on this Mac.
    Full,
    /// Look, and change nothing.
    ReadOnly,
    /// The daemon hasn't said. Treated as [`Self::ReadOnly`].
    Unknown,
}
#[derive(Clone)]
pub enum CatalogSource {
    Local(PathBuf),
    #[cfg(unix)]
    Remote(Arc<RemoteSource>),
}
/// One machine's route, shared by every source of the same machine.
#[cfg(unix)]
type RouteSlot = std::sync::Mutex<Option<crate::tmux_ssh::RemoteTransport>>;
#[cfg(unix)]
type SharedRoute = Arc<RouteSlot>;
/// A machine and the environment it must prove. ssh says which machine a
/// destination leads to (`tmux_ssh::machine`); until it did, the destination
/// as written stands for it.
#[cfg(unix)]
#[derive(Clone, PartialEq, Eq)]
struct MachineKey {
    name: MachineName,
    environment: Option<String>,
}
#[cfg(unix)]
#[derive(Clone, PartialEq, Eq)]
enum MachineName {
    Written(String),
    Resolved(String),
}
/// The routes of the sources that exist, by machine. The app opened a source
/// per window, picker and fleet row, and each opened its own SSH forward to the
/// same machine; a healthy route is now shared, so one machine has one
/// forward, however it is written (#937). A route keeps the key it was made
/// for: what ssh says later never files it under another machine. Held weakly:
/// the route ends with the last source of its machine.
#[cfg(unix)]
static ROUTES: std::sync::Mutex<Vec<(MachineKey, std::sync::Weak<RouteSlot>)>> =
    std::sync::Mutex::new(Vec::new());
#[cfg(unix)]
fn shared_route(name: MachineName, expected_environment: Option<&str>) -> SharedRoute {
    let key = MachineKey {
        name,
        environment: expected_environment.map(str::to_owned),
    };
    let Ok(mut routes) = ROUTES.lock() else {
        return Arc::default();
    };
    routes.retain(|(_, route)| route.strong_count() > 0);
    if let Some(route) = routes
        .iter()
        .find(|(known, _)| *known == key)
        .and_then(|(_, route)| route.upgrade())
    {
        return route;
    }
    let route = SharedRoute::default();
    routes.push((key, Arc::downgrade(&route)));
    route
}
/// The Mac woke or its network changed: probe every shared SSH route
/// (`source_wake.rs`, card #886).
pub fn probe_routes() {
    #[cfg(unix)]
    wake::probe_routes();
}
/// Wake probe rounds this process has started, for the app's tests.
#[doc(hidden)]
pub fn route_probe_rounds() -> u64 {
    #[cfg(unix)]
    return wake::rounds_started();
    #[cfg(not(unix))]
    0
}
#[cfg(unix)]
#[path = "source_proof.rs"]
mod proof;
#[cfg(unix)]
#[path = "source_wake.rs"]
mod wake;
/// How many tunnels one discovery opens while the name keeps moving: a config
/// edited meanwhile moves it once, a `Match exec` may never stop.
#[cfg(unix)]
const OPENINGS: usize = 2;
/// What a source knows of the route it used last.
#[cfg(unix)]
#[derive(Default)]
struct Used {
    /// The route itself; any other one must be asked for by name again.
    generation: Option<uuid::Uuid>,
    /// How often a reset asked where the name leads now (#1016), and how many
    /// of those an answer of ssh has settled: until all are, not even that
    /// route is used unasked.
    asked: u64,
    settled: u64,
    proof: proof::Proof,
}
#[cfg(unix)]
pub struct RemoteSource {
    /// The way to the machine. What it is, only `route.rs` knows.
    way: Route,
    grant: Grant,
    expected_environment: Option<String>,
    /// Its machine's route; another one once the name leads elsewhere.
    route: std::sync::Mutex<SharedRoute>,
    used: std::sync::Mutex<Used>,
    opening: std::sync::Mutex<Option<Arc<AtomicBool>>>,
    stopped: AtomicBool,
}
impl CatalogSource {
    #[cfg(unix)]
    pub fn remote(way: impl Into<Route>, expected_environment: Option<String>) -> Self {
        let way = way.into();
        let grant = way.unasked_grant();
        Self::granted(way, expected_environment, grant)
    }
    /// A saved machine, by the address its record holds. An address this app
    /// doesn't know is an error, never SSH by default and never this Mac.
    #[cfg(unix)]
    pub fn saved(
        address: &str,
        expected_environment: Option<String>,
    ) -> Result<Self, crate::tmux_ssh::Error> {
        Ok(Self::remote(Route::parse(address)?, expected_environment))
    }
    /// A machine whose daemon grants this app `grant`.
    #[cfg(unix)]
    pub fn granted(
        way: impl Into<Route>,
        expected_environment: Option<String>,
        grant: Grant,
    ) -> Self {
        let way = way.into();
        let name = way.name();
        let used = Used {
            proof: proof::Proof::last(name),
            ..Used::default()
        };
        let route = shared_route(
            MachineName::Written(name.to_owned()),
            expected_environment.as_deref(),
        );
        Self::Remote(Arc::new(RemoteSource {
            way,
            grant,
            expected_environment,
            route: std::sync::Mutex::new(route),
            used: std::sync::Mutex::new(used),
            opening: std::sync::Mutex::new(None),
            stopped: AtomicBool::new(false),
        }))
    }
    /// Whether this is another machine than this Mac. A feature that acts on
    /// files, ports or windows of "the machine" asks this, never how it is
    /// reached.
    pub fn is_remote(&self) -> bool {
        match self {
            Self::Local(_) => false,
            #[cfg(unix)]
            Self::Remote(_) => true,
        }
    }
    /// Whether this app may change things there. The daemon enforces it; this
    /// keeps the app from offering what would be refused.
    pub fn may_change(&self) -> bool {
        match self {
            Self::Local(_) => true,
            #[cfg(unix)]
            Self::Remote(source) => source.grant == Grant::Full,
        }
    }
    /// The machine as it was written, without the environment it must prove;
    /// `None` for this Mac. For comparing only: it is no address.
    pub fn written_machine(&self) -> Option<String> {
        match self {
            Self::Local(_) => None,
            #[cfg(unix)]
            Self::Remote(source) => Some(source.way.key()),
        }
    }
    /// Names the machine this source reaches, as it was written: two sources
    /// with the same key share one route. Never contains credentials.
    pub fn machine_key(&self) -> String {
        match self {
            Self::Local(record) => format!("local:{}", record.display()),
            #[cfg(unix)]
            Self::Remote(source) => format!(
                "{}|{}",
                source.way.key(),
                source.expected_environment.as_deref().unwrap_or_default()
            ),
        }
    }
    /// The SSH destination a remote source reaches, for the SSH tests. No app
    /// build has it: ask [`Self::is_remote`].
    #[cfg(any(test, feature = "test-route"))]
    #[doc(hidden)]
    pub fn ssh_target(&self) -> Option<&str> {
        match self {
            Self::Local(_) => None,
            #[cfg(unix)]
            Self::Remote(source) => source.way.ssh_target(),
        }
    }
    pub(super) fn discover(&self, cancelled: &Arc<AtomicBool>) -> Result<Owner, Error> {
        match self {
            Self::Local(record) => {
                let _ = cancelled;
                Ok(Owner::Local(Arc::new(LocalDaemon::discover(record)?)))
            }
            #[cfg(unix)]
            Self::Remote(source) => source.discover(cancelled),
        }
    }
    pub(super) fn reset(&self, current: Option<&Owner>) -> Result<(), Error> {
        #[cfg(unix)]
        if let Self::Remote(source) = self {
            // Going Home or refreshing also reads ~/.ssh/config again (#1016).
            // The route itself stays: only a name that moved leaves it.
            source.used().asked += 1;
            source.way.ask_again();
        }
        #[cfg(unix)]
        if let (Self::Remote(source), Some(Owner::Remote(current))) = (self, current)
            && let route = source.route()
            && let Ok(mut cached) = route.lock()
            && cached
                .as_ref()
                .is_some_and(|route| route.generation() == current.generation())
        {
            // Both foreground and layout workers reset. Only the worker holding
            // this generation can invalidate it, never a replacement route.
            // A reset is ordinary navigation (Home, refresh): a route that
            // still answers stays, for this source and the others sharing it.
            // So does a slow one, whose probe heard nothing while ssh runs: a
            // new forward would pay a fresh handshake on the same slow link
            // (card #886). A route whose ssh exited, whose listener is gone or
            // whose daemon answers with an error is replaced, also when only
            // the daemon behind a running forward went away (reviews of
            // 18c558c5 and 01c1de50).
            if cached.as_ref().is_some_and(|route| {
                matches!(
                    route.probe(),
                    crate::tmux_ssh::Probe::Answered | crate::tmux_ssh::Probe::Silent
                )
            }) {
                return Ok(());
            }
            if let Some(route) = cached.as_ref() {
                route.shutdown_owned().map_err(super::owner::remote_error)?;
            }
            cached.take();
        }
        #[cfg(not(unix))]
        let _ = current;
        Ok(())
    }
    /// A person read that the machine `environment` answered instead of the one
    /// before, and chose to use it: the next discovery takes that one, and no
    /// other. False when it is not the machine that was refused last. Never for
    /// a refresh or a retry, whoever asks for it.
    pub fn accept_machine(&self, environment: &str) -> bool {
        match self {
            Self::Local(_) => false,
            #[cfg(unix)]
            Self::Remote(source) => (source.used().proof).accept(source.way.name(), environment),
        }
    }
    /// The machine this source takes, once one answered; for tests.
    #[doc(hidden)]
    pub fn proven_machine(&self) -> Option<String> {
        match self {
            Self::Local(_) => None,
            #[cfg(unix)]
            Self::Remote(source) => source.used().proof.environment().map(str::to_owned),
        }
    }
    /// Stands in for an answer of the machine `environment` in the app's
    /// tests, which have no ssh: whether the source takes it.
    #[doc(hidden)]
    pub fn machine_answers_fixture(&self, environment: &str) -> bool {
        match self {
            Self::Local(_) => false,
            #[cfg(unix)]
            Self::Remote(source) => {
                (source.used().proof).holds(source.way.name(), Some(environment))
            }
        }
    }
    /// Shutdown boundary after the app event loop, never an active UI callback.
    /// Stops owned forwarding only; local and remote daemons remain untouched.
    pub fn shutdown(&self) -> Result<(), Error> {
        #[cfg(unix)]
        if let Self::Remote(source) = self {
            source.stopped.store(true, Ordering::Release);
            if let Some(opening) = source.opening.lock().map_err(|_| Error::Retired)?.as_ref() {
                opening.store(true, Ordering::Release);
            }
            // Another source of the same machine still uses the route: it ends
            // with the last one (or with the app, through the forward's guard).
            let route = source
                .route
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if Arc::strong_count(&route) > 1 {
                return Ok(());
            }
            let mut cached = route.lock().map_err(|_| Error::Retired)?;
            if let Some(route) = cached.as_ref() {
                route.shutdown_owned().map_err(super::owner::remote_error)?;
            }
            cached.take();
        }
        Ok(())
    }
}
#[cfg(unix)]
impl RemoteSource {
    fn route(&self) -> SharedRoute {
        self.route
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
    fn used(&self) -> std::sync::MutexGuard<'_, Used> {
        self.used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    /// Takes the route of `name`, and leaves the one it had.
    fn settle(&self, name: MachineName) -> SharedRoute {
        let route = shared_route(name, self.expected_environment.as_deref());
        *self
            .route
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = route.clone();
        route
    }
    fn live(&self, cancelled: &AtomicBool) -> Result<(), Error> {
        if cancelled.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
            return Err(Error::Retired);
        }
        Ok(())
    }
    fn discover(&self, cancelled: &Arc<AtomicBool>) -> Result<Owner, Error> {
        let deadline = Instant::now() + Duration::from_secs(15);
        for _ in 0..OPENINGS {
            self.live(cancelled)?;
            // The route it uses already leads to its machine, whatever the
            // config says by now. A busy one is another source's to open.
            let route = self.route();
            let mut keep = false;
            if let Ok(mut cached) = route.try_lock() {
                drop_exited(&mut cached)?;
                let used = self.used();
                if let Some(route) = cached.as_ref()
                    && Some(route.generation()) == used.generation
                {
                    if used.settled == used.asked {
                        return fork(route);
                    }
                    keep = true;
                }
            }
            if let Some(owner) = self.join(keep, cancelled, deadline)? {
                return Ok(owner);
            }
        }
        // Not again by itself: each attempt opens this many tunnels for nothing.
        Err(super::owner::remote_error(self.way.unsettled()))
    }
    /// Joins or opens the route of the machine ssh names right now. `None`
    /// when the name moved while the route opened: that one is gone again.
    fn join(
        &self,
        keep: bool,
        cancelled: &Arc<AtomicBool>,
        deadline: Instant,
    ) -> Result<Option<Owner>, Error> {
        let asked = self.used().asked;
        let machine = self.way.machine(cancelled);
        let route = match &machine {
            Some(machine) => self.settle(MachineName::Resolved(machine.clone())),
            // ssh doesn't say. Its own live route is still the right one;
            // another machine's may not be.
            None if keep => self.route(),
            None => self.settle(MachineName::Written(self.way.name().to_owned())),
        };
        let mut cached = loop {
            self.live(cancelled)?;
            if Instant::now() >= deadline {
                return Err(super::owner::remote_error(
                    crate::tmux_ssh::TransportError::Timeout,
                ));
            }
            match route.try_lock() {
                Ok(cached) => break cached,
                Err(TryLockError::Poisoned(_)) => return Err(Error::Retired),
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
            }
        };
        drop_exited(&mut cached)?;
        if cached.is_none() {
            let opened = self.open(cancelled, deadline)?;
            let moved = machine.is_some() && self.way.machine(cancelled) != machine;
            if moved || self.live(cancelled).is_err() {
                opened
                    .shutdown_owned()
                    .map_err(super::owner::remote_error)?;
                return self.live(cancelled).map(|()| None);
            }
            *cached = Some(opened);
        }
        self.live(cancelled)?;
        let route = cached.as_ref().ok_or(Error::Retired)?;
        let mut used = self.used();
        if !used.proof.holds(self.way.name(), route.environment_id()) {
            used.generation = None;
            let other = route.environment_id().map(str::to_owned);
            return Err(super::owner::remote_error(
                crate::tmux_ssh::DiscoveryError::OtherMachine(other).into(),
            ));
        }
        used.generation = Some(route.generation());
        used.settled = asked;
        fork(route).map(Some)
    }
    fn open(
        &self,
        cancelled: &Arc<AtomicBool>,
        deadline: Instant,
    ) -> Result<crate::tmux_ssh::RemoteTransport, Error> {
        {
            let mut opening = self.opening.lock().map_err(|_| Error::Retired)?;
            if self.stopped.load(Ordering::Acquire) {
                return Err(Error::Retired);
            }
            *opening = Some(cancelled.clone());
        }
        let result = self
            .way
            .open(self.expected_environment.as_deref(), cancelled, deadline);
        self.opening.lock().map_err(|_| Error::Retired)?.take();
        result.map_err(super::owner::remote_error)
    }
}
#[cfg(unix)]
fn fork(route: &crate::tmux_ssh::RemoteTransport) -> Result<Owner, Error> {
    let route = route.fork().map_err(super::owner::remote_error)?;
    Ok(Owner::Remote(Arc::new(route)))
}

/// A shared route whose forward has ended (the network went away, ssh
/// exited) can never answer again. Only a worker that holds an owner of it
/// may reset it, and a discovery that fails on it never gets one, so without
/// this every later discovery of the machine forked the dead route and failed
/// at once, also after the network was back and after a refresh (#853).
/// Discovery replaces it instead. A forward that still runs is kept: whether
/// its daemon still answers is the reset's proof to make.
#[cfg(unix)]
fn drop_exited(cached: &mut Option<crate::tmux_ssh::RemoteTransport>) -> Result<(), Error> {
    if cached.as_ref().is_some_and(|route| !route.forwarding())
        && let Some(route) = cached.take()
    {
        route.shutdown_owned().map_err(super::owner::remote_error)?;
    }
    Ok(())
}
#[cfg(all(test, unix))]
#[path = "source_identity_tests.rs"]
mod identity_tests;
#[cfg(all(test, unix))]
#[path = "source_real_daemon_tests.rs"]
mod real_daemon_tests;
#[cfg(all(test, unix))]
#[path = "source_tests.rs"]
mod tests;
