//! The Mac woke or its network changed: every shared SSH route is probed
//! (card #886). A probe checks; it never replaces a route that answers,
//! however slowly. A route is replaced when its ssh exited, its listener is
//! gone or its daemon answers with an error, or after two misses: two probes
//! that each heard nothing at all for [`MISS`]. Its ssh may sit on a network
//! that went away, where only the 45 s keep-alive would notice. Lanes on a
//! replaced route end at once and reconnect through a new forward.
use super::{ROUTES, RouteSlot, SharedRoute};
use crate::tmux_ssh::Probe;
use std::{
    sync::{Mutex, PoisonError},
    time::Duration,
};

/// How long a wake probe waits for any answer before it counts a miss: the
/// remote-route probe of the reference app. A slow answer is an answer.
const MISS: Duration = Duration::from_secs(15);

static ROUNDS: Rounds = Rounds::new();
/// Rounds started in this process, for [`rounds_started`].
static STARTED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How many probe rounds this process has started: lets the app's tests see
/// that a network change reaches the route probe, without a route.
pub(super) fn rounds_started() -> u64 {
    STARTED.load(std::sync::atomic::Ordering::Acquire)
}

pub(super) fn probe_routes() {
    let (rounds, routes, limit) = app();
    wake(rounds, routes, limit);
}
/// What the app's wake probe runs with: the process's rounds, every shared
/// route, and the 15 s miss. Tests check these without probing any route.
fn app() -> (&'static Rounds, fn() -> Vec<SharedRoute>, Duration) {
    (&ROUNDS, every_route, MISS)
}
fn every_route() -> Vec<SharedRoute> {
    ROUTES
        .lock()
        .map(|routes| {
            let mut every: Vec<SharedRoute> = Vec::new();
            for route in routes.iter().filter_map(|(_, route)| route.upgrade()) {
                // One route stands there under several names.
                if !every
                    .iter()
                    .any(|known| std::sync::Arc::ptr_eq(known, &route))
                {
                    every.push(route);
                }
            }
            every
        })
        .unwrap_or_default()
}

/// Starts a round of probes on its own thread, never the caller's. A call
/// while a round runs is not dropped: exactly one more round runs after it,
/// so the change that mattered in a burst of path updates is probed too.
fn wake(rounds: &'static Rounds, routes: fn() -> Vec<SharedRoute>, limit: Duration) {
    if !rounds.request() {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("tmux-route-probe".into())
        .spawn(move || run_rounds(rounds, routes, limit));
    if spawned.is_err() {
        rounds.abandon();
    }
}
/// Runs rounds until no call came in during the last one. A round that
/// panics still frees the next wake.
fn run_rounds(rounds: &Rounds, routes: impl Fn() -> Vec<SharedRoute>, limit: Duration) {
    struct Abandon<'a>(&'a Rounds);
    impl Drop for Abandon<'_> {
        fn drop(&mut self) {
            if std::thread::panicking() {
                self.0.abandon();
            }
        }
    }
    let _abandon = Abandon(rounds);
    loop {
        STARTED.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        probe_each(&routes(), limit);
        if !rounds.finished() {
            break;
        }
    }
}

/// Whether a round runs, and whether another was asked for meanwhile.
struct Rounds(Mutex<(bool, bool)>);
impl Rounds {
    const fn new() -> Self {
        Self(Mutex::new((false, false)))
    }
    /// True: start a round now. False: one runs, and it runs once more.
    fn request(&self) -> bool {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (running, pending) = &mut *state;
        if *running {
            *pending = true;
            return false;
        }
        *running = true;
        true
    }
    /// A round ended. True: run one more, a call came in during it.
    fn finished(&self) -> bool {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let (running, pending) = &mut *state;
        if std::mem::take(pending) {
            return true;
        }
        *running = false;
        false
    }
    /// No round runs and none is asked for. Reads only: unlike `request`,
    /// it never queues a round.
    #[cfg(test)]
    fn idle(&self) -> bool {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) == (false, false)
    }
    /// The rounds ended early (no thread, a panic): the next wake starts one.
    fn abandon(&self) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = (false, false);
    }
}

/// Probes every route side by side: a slow route doesn't hold up the others.
fn probe_each(routes: &[SharedRoute], limit: Duration) -> Vec<Probed> {
    std::thread::scope(|scope| {
        let probes: Vec<_> = routes
            .iter()
            .map(|route| scope.spawn(move || probe_route(route, limit)))
            .collect();
        probes
            .into_iter()
            .map(|probe| probe.join().unwrap_or(Probed::Gone))
            .collect()
    })
}
/// What a wake probe did with one route.
#[derive(Debug, PartialEq, Eq)]
enum Probed {
    /// No route, or another generation took its place meanwhile.
    Gone,
    Kept,
    Replaced,
}
/// One route's wake probe. It runs on a fork, outside the route's lock, so
/// discovery of the machine is not held up by it. A miss is `limit` with no
/// answer at all; a second miss, or a failure, replaces the route.
fn probe_route(slot: &RouteSlot, limit: Duration) -> Probed {
    let Some((generation, lane)) = slot.lock().ok().and_then(|cached| {
        let route = cached.as_ref()?;
        Some((route.generation(), route.fork().ok()))
    }) else {
        return Probed::Gone;
    };
    let probe = |lane: &Option<crate::tmux_ssh::RemoteTransport>| {
        lane.as_ref()
            .map_or(Probe::Failed, |lane| lane.probe_within(limit))
    };
    let dead = match probe(&lane) {
        Probe::Answered => false,
        Probe::Failed => true,
        Probe::Silent => probe(&lane) != Probe::Answered,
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
#[cfg(test)]
#[path = "source_wake_tests.rs"]
pub(super) mod tests;
