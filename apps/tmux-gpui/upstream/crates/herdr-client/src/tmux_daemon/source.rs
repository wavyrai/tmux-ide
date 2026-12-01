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
/// A machine: its SSH target and the environment it must prove.
#[cfg(unix)]
type MachineKey = (String, Option<String>);
/// The routes of the sources that exist, by machine. The app opened a source
/// per window, picker and fleet row, and each opened its own SSH forward to the
/// same machine; a healthy route is now shared, so one machine has one
/// forward. Held weakly: the route ends with the last source of its machine.
#[cfg(unix)]
static ROUTES: std::sync::Mutex<Vec<(MachineKey, std::sync::Weak<RouteSlot>)>> =
    std::sync::Mutex::new(Vec::new());
#[cfg(unix)]
fn shared_route(
    target: &crate::tmux_ssh::SshTarget,
    expected_environment: Option<&str>,
) -> SharedRoute {
    let key = (
        target.as_str().to_owned(),
        expected_environment.map(str::to_owned),
    );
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
/// The Mac woke or its network changed: probe every shared SSH route at once,
/// off the caller's thread. A probe never replaces a route that answers. One
/// that fails is replaced; one that stays silent is probed once more, and
/// replaced only on a second miss, since its ssh may sit on a network that
/// went away and only its 45 s keep-alive would notice (card #886). Lanes
/// on a replaced route end at once and reconnect through a new forward.
/// A probe round that is still running absorbs the next call.
pub fn probe_routes() {
    #[cfg(unix)]
    {
        static PROBING: AtomicBool = AtomicBool::new(false);
        if PROBING.swap(true, Ordering::AcqRel) {
            return;
        }
        let routes: Vec<SharedRoute> = ROUTES
            .lock()
            .map(|routes| {
                routes
                    .iter()
                    .filter_map(|(_, route)| route.upgrade())
                    .collect()
            })
            .unwrap_or_default();
        let spawned = std::thread::Builder::new()
            .name("tmux-route-probe".into())
            .spawn(move || {
                probe_each(&routes);
                PROBING.store(false, Ordering::Release);
            });
        if spawned.is_err() {
            PROBING.store(false, Ordering::Release);
        }
    }
}
/// Probes every route side by side: a slow route doesn't hold up the others.
#[cfg(unix)]
fn probe_each(routes: &[SharedRoute]) -> Vec<Probed> {
    std::thread::scope(|scope| {
        let probes: Vec<_> = routes
            .iter()
            .map(|route| scope.spawn(|| probe_route(route)))
            .collect();
        probes
            .into_iter()
            .map(|probe| probe.join().unwrap_or(Probed::Gone))
            .collect()
    })
}
/// What a wake probe did with one route.
#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum Probed {
    /// No route, or another generation took its place meanwhile.
    Gone,
    Kept,
    Replaced,
}
/// One route's wake probe. The probe runs on a fork, outside the route's
/// lock, so discovery of the machine is not held up by it.
#[cfg(unix)]
fn probe_route(slot: &RouteSlot) -> Probed {
    use crate::tmux_ssh::Probe;
    let Some((generation, lane)) = slot.lock().ok().and_then(|cached| {
        let route = cached.as_ref()?;
        Some((route.generation(), route.fork().ok()))
    }) else {
        return Probed::Gone;
    };
    let missed = |lane: &Option<crate::tmux_ssh::RemoteTransport>| {
        lane.as_ref().map_or(Probe::Failed, |lane| lane.probe())
    };
    let dead = match missed(&lane) {
        Probe::Answered => false,
        Probe::Failed => true,
        Probe::Silent => missed(&lane) != Probe::Answered,
    };
    drop(lane);
    if !dead {
        return Probed::Kept;
    }
    let Ok(mut cached) = slot.lock() else {
        return Probed::Gone;
    };
    if cached.as_ref().map(|route| route.generation()) != Some(generation) {
        return Probed::Gone;
    }
    if let Some(route) = cached.take() {
        let _ = route.shutdown_owned();
    }
    Probed::Replaced
}
#[cfg(unix)]
pub struct RemoteSource {
    target: crate::tmux_ssh::SshTarget,
    expected_environment: Option<String>,
    route: SharedRoute,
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
            route,
            opening: std::sync::Mutex::new(None),
            stopped: AtomicBool::new(false),
        }))
    }
    /// Names the machine this source reaches: two sources with the same key
    /// share one route. Never contains credentials.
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
        if let (Self::Remote(source), Some(Owner::Remote(current))) = (self, current)
            && let Ok(mut cached) = source.route.lock()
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
            if Arc::strong_count(&source.route) > 1 {
                return Ok(());
            }
            let mut cached = source.route.lock().map_err(|_| Error::Retired)?;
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
    fn discover(&self, cancelled: &Arc<AtomicBool>) -> Result<Owner, Error> {
        use std::{
            sync::TryLockError,
            time::{Duration, Instant},
        };
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut cached = loop {
            if cancelled.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
                return Err(Error::Retired);
            }
            if Instant::now() >= deadline {
                return Err(super::owner::remote_error(
                    crate::tmux_ssh::TransportError::Timeout,
                ));
            }
            match self.route.try_lock() {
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
            let result = crate::tmux_ssh::RemoteTransport::connect(
                &self.target,
                self.expected_environment.as_deref(),
                cancelled,
                deadline,
            );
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
#[path = "source_tests.rs"]
mod tests;
