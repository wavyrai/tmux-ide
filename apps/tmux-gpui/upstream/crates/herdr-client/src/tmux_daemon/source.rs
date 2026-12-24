use super::{Error, LocalDaemon, owner::Owner};
#[cfg(unix)]
use std::sync::atomic::Ordering;
use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
};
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
/// forward, however it is written (#937). A route may stand here under its
/// machine and under each way it was written. Held weakly: the route ends with the last source of its machine.
#[cfg(unix)]
static ROUTES: std::sync::Mutex<Vec<(MachineKey, std::sync::Weak<RouteSlot>)>> =
    std::sync::Mutex::new(Vec::new());
#[cfg(unix)]
fn shared_route(
    target: &crate::tmux_ssh::SshTarget,
    expected_environment: Option<&str>,
) -> SharedRoute {
    let key = MachineKey {
        name: MachineName::Written(target.as_str().to_owned()),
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
#[path = "source_wake.rs"]
mod wake;
#[cfg(unix)]
pub struct RemoteSource {
    target: crate::tmux_ssh::SshTarget,
    expected_environment: Option<String>,
    /// Its machine's route; another one once the name leads elsewhere.
    route: std::sync::Mutex<SharedRoute>,
    opening: std::sync::Mutex<Option<Arc<AtomicBool>>>,
    stopped: AtomicBool,
}
impl CatalogSource {
    #[cfg(unix)]
    pub fn remote(
        target: crate::tmux_ssh::SshTarget,
        expected_environment: Option<String>,
    ) -> Self {
        let route = shared_route(&target, expected_environment.as_deref());
        Self::Remote(Arc::new(RemoteSource {
            target,
            expected_environment,
            route: std::sync::Mutex::new(route),
            opening: std::sync::Mutex::new(None),
            stopped: AtomicBool::new(false),
        }))
    }
    /// Names the machine this source reaches, as it was written: two sources
    /// with the same key share one route. Never contains credentials.
    pub fn machine_key(&self) -> String {
        match self {
            Self::Local(record) => format!("local:{}", record.display()),
            #[cfg(unix)]
            Self::Remote(source) => format!(
                "ssh:{}|{}",
                source.target.as_str(),
                source.expected_environment.as_deref().unwrap_or_default()
            ),
        }
    }
    /// The SSH destination a remote source reaches; `None` for a local record.
    pub fn ssh_target(&self) -> Option<&str> {
        match self {
            Self::Local(_) => None,
            #[cfg(unix)]
            Self::Remote(source) => Some(source.target.as_str()),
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
            crate::tmux_ssh::recheck(&source.target);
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
    /// Takes the route of the machine ssh says the destination leads to.
    /// Without an answer the source keeps the route it has.
    fn settle(&self, cancelled: &AtomicBool) -> SharedRoute {
        if let Some(machine) = crate::tmux_ssh::machine(&self.target, cancelled) {
            self.settle_on(machine);
        }
        self.route()
    }
    fn settle_on(&self, machine: String) {
        let key = |name| MachineKey {
            name,
            environment: self.expected_environment.clone(),
        };
        let machine = key(MachineName::Resolved(machine));
        let written = key(MachineName::Written(self.target.as_str().to_owned()));
        let Ok(mut routes) = ROUTES.lock() else {
            return;
        };
        routes.retain(|(_, route)| route.strong_count() > 0);
        let mut own = self
            .route
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let settled = routes
            .iter()
            .find(|(known, _)| *known == machine)
            .and_then(|(_, route)| route.upgrade());
        let route = settled.unwrap_or_else(|| {
            let another_machines = routes.iter().any(|(known, route)| {
                matches!(known.name, MachineName::Resolved(_))
                    && std::ptr::eq(route.as_ptr(), Arc::as_ptr(&own))
            });
            let route = if another_machines {
                SharedRoute::default()
            } else {
                own.clone()
            };
            routes.push((machine, Arc::downgrade(&route)));
            route
        });
        // The next source written this way starts on it.
        routes.retain(|(known, _)| *known != written);
        routes.push((written, Arc::downgrade(&route)));
        *own = route;
    }
    fn discover(&self, cancelled: &Arc<AtomicBool>) -> Result<Owner, Error> {
        use std::{
            sync::TryLockError,
            time::{Duration, Instant},
        };
        let deadline = Instant::now() + Duration::from_secs(15);
        if cancelled.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
            return Err(Error::Retired);
        }
        let route = self.settle(cancelled);
        let mut cached = loop {
            if cancelled.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
                return Err(Error::Retired);
            }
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
        let created = cached.is_none();
        if created {
            {
                let mut opening = self.opening.lock().map_err(|_| Error::Retired)?;
                if self.stopped.load(Ordering::Acquire) {
                    return Err(Error::Retired);
                }
                *opening = Some(cancelled.clone());
            }
            let target = self.target.as_str();
            let result = super::parked::PARKED.check(target).and_then(|()| {
                crate::tmux_ssh::RemoteTransport::connect(
                    &self.target,
                    self.expected_environment.as_deref(),
                    cancelled,
                    deadline,
                )
                .inspect_err(|error| super::parked::PARKED.note(target, error))
            });
            self.opening.lock().map_err(|_| Error::Retired)?.take();
            *cached = Some(result.map_err(super::owner::remote_error)?);
        }
        if cancelled.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
            if created {
                if let Some(route) = cached.as_ref() {
                    route.shutdown_owned().map_err(super::owner::remote_error)?;
                }
                cached.take();
            }
            return Err(Error::Retired);
        }
        let route = cached
            .as_ref()
            .ok_or(Error::Retired)?
            .fork()
            .map_err(super::owner::remote_error)?;
        Ok(Owner::Remote(Arc::new(route)))
    }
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
#[path = "source_real_daemon_tests.rs"]
mod real_daemon_tests;
#[cfg(all(test, unix))]
#[path = "source_tests.rs"]
mod tests;
