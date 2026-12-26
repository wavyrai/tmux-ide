#![allow(clippy::unwrap_used)]
use super::super::tests::{Answer, answering_fixture};
use super::*;
use crate::tmux_ssh::RemoteTransport;
use std::{
    sync::{Arc, OnceLock},
    thread,
    time::Instant,
};

fn route(answer: Answer) -> SharedRoute {
    Arc::new(Mutex::new(Some(answering_fixture(answer))))
}
fn generation(slot: &RouteSlot) -> Option<uuid::Uuid> {
    slot.lock()
        .unwrap()
        .as_ref()
        .map(RemoteTransport::generation)
}
fn end(slot: &RouteSlot) {
    if let Some(route) = slot.lock().unwrap().take() {
        route.shutdown_fixture().unwrap();
    }
}
/// Waits up to `limit` for `done`.
fn eventually(limit: Duration, done: impl Fn() -> bool) -> bool {
    let started = Instant::now();
    while started.elapsed() < limit {
        if done() {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    done()
}

/// Review of e7e8fce86, item 1: a wake probe replaced a route whose daemon
/// answered every request in 2.6 s, after two 2.5 s misses. A miss is now 15 s
/// with no answer at all, as the reference app's remote-route probe: a
/// daemon that answers in 3 s or in 14 s is alive and kept. One that never
/// answers is replaced after two misses, about 30 s.
#[test]
fn a_wake_probe_keeps_a_slow_route_and_replaces_one_silent_for_two_misses() {
    let s = Duration::from_secs;
    assert_eq!(MISS, s(15));
    let routes = [
        route(Answer::After(s(0))),
        route(Answer::After(s(3))),
        route(Answer::After(s(14))),
        route(Answer::After(s(60))),
    ];
    let before = generation(&routes[1]);
    let started = Instant::now();
    let probed = probe_each(&routes, MISS);
    let took = started.elapsed();
    assert_eq!(
        probed,
        [Probed::Kept, Probed::Kept, Probed::Kept, Probed::Replaced],
        "answers at once, at 3 s, at 14 s, never"
    );
    assert_eq!(generation(&routes[1]), before);
    assert!(
        took >= s(30) - Duration::from_millis(200) && took < s(34),
        "the silent route was replaced after {took:?}, not two 15 s misses"
    );
    for route in &routes {
        end(route);
    }
}

/// A route is replaced at once on a failure (an error status, an answer
/// that is not HTTP), and on a second miss; a first miss followed by an
/// answer keeps it. The forks already handed out end with a replaced route,
/// so their lanes reconnect through a new forward. A short bound stands in
/// for the 15 s one.
#[test]
fn a_wake_probe_replaces_a_route_only_on_a_failure_or_two_misses() {
    let miss = Duration::from_millis(500);
    let slow = Duration::from_secs(2);
    for (label, answer, expected) in [
        ("answers", Answer::After(Duration::ZERO), Probed::Kept),
        (
            "one miss, then answers",
            Answer::SlowOnce(slow, 200),
            Probed::Kept,
        ),
        ("two misses", Answer::After(slow), Probed::Replaced),
        ("an error status", Answer::Status(503), Probed::Replaced),
        ("not HTTP", Answer::Junk, Probed::Replaced),
    ] {
        let slot = route(answer);
        let before = generation(&slot);
        let owner = slot.lock().unwrap().as_ref().unwrap().fork().unwrap();
        assert_eq!(probe_route(&slot, miss), expected, "{label}");
        if expected == Probed::Kept {
            assert_eq!(generation(&slot), before, "{label}");
            assert!(owner.capability_route().is_ok(), "{label}");
            drop(owner);
            end(&slot);
        } else {
            assert_eq!(generation(&slot), None, "{label}: the dead route was kept");
            assert!(
                owner.capability_route().is_err(),
                "{label}: its lanes live on"
            );
        }
    }
    assert_eq!(probe_route(&Mutex::new(None), miss), Probed::Gone);
}

/// The routes are probed side by side, so a slow machine does not hold up
/// the others: two routes that each miss twice take two misses together.
#[test]
fn a_wake_probe_probes_every_route_side_by_side() {
    let miss = Duration::from_millis(500);
    let slow = Duration::from_secs(3);
    let routes = [
        route(Answer::After(Duration::ZERO)),
        route(Answer::After(slow)),
        route(Answer::After(slow)),
    ];
    let started = Instant::now();
    assert_eq!(
        probe_each(&routes, miss),
        [Probed::Kept, Probed::Replaced, Probed::Replaced]
    );
    assert!(
        started.elapsed() < miss * 3,
        "one route at a time: {:?}",
        started.elapsed()
    );
    end(&routes[0]);
}

/// A route replaced while its wake probe ran (a discovery found it dead and
/// opened another) is not the probe's to end: the probe leaves the new one.
#[test]
fn a_wake_probe_leaves_a_route_that_replaced_the_one_it_probed() {
    let slot = route(Answer::After(Duration::from_secs(4)));
    let swap = {
        let slot = slot.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(500));
            let fresh = answering_fixture(Answer::After(Duration::ZERO));
            slot.lock().unwrap().replace(fresh).unwrap()
        })
    };
    assert_eq!(probe_route(&slot, Duration::from_secs(1)), Probed::Gone);
    swap.join().unwrap().shutdown_fixture().unwrap();
    assert!(generation(&slot).is_some(), "the probe ended the new route");
    end(&slot);
}

/// Review of e7e8fce86, items 2 and 3: one round at a time; a call during a
/// round asks for exactly one more, never for more; and the next wake after
/// the rounds end (or are abandoned) starts again.
#[test]
fn wake_rounds_run_one_at_a_time_and_queue_one_more() {
    let rounds = Rounds::new();
    assert!(rounds.request(), "the first wake started nothing");
    assert!(!rounds.request(), "two rounds at once");
    assert!(!rounds.request(), "two rounds at once");
    assert!(rounds.finished(), "the change during the round was dropped");
    assert!(!rounds.finished(), "a burst ran more than one more round");
    assert!(rounds.request(), "a later wake does nothing");
    rounds.abandon();
    assert!(rounds.request(), "an abandoned round blocks the next wake");
}

static CHANGE: OnceLock<SharedRoute> = OnceLock::new();
fn change_route() -> Vec<SharedRoute> {
    CHANGE.get().into_iter().cloned().collect()
}
/// Review of e7e8fce86, item 2: a network change that came while a round ran
/// was dropped. The route's first answer takes 1 s (alive, kept); after that
/// it answers 503. A second wake 0.3 s into the first round must still probe
/// it, and replace it. Then the rounds are over: a later wake starts one.
#[test]
fn a_change_during_a_round_is_probed_after_it() {
    let rounds: &'static Rounds = Box::leak(Box::new(Rounds::new()));
    let slot = CHANGE.get_or_init(|| route(Answer::SlowOnce(Duration::from_secs(1), 503)));
    wake(rounds, change_route, Duration::from_secs(5));
    thread::sleep(Duration::from_millis(300));
    wake(rounds, change_route, Duration::from_secs(5));
    assert!(
        eventually(Duration::from_secs(8), || generation(slot).is_none()),
        "the change during the round was never probed"
    );
    assert!(
        eventually(Duration::from_secs(3), || rounds.idle()),
        "the rounds never ended"
    );
}

static SILENT: OnceLock<SharedRoute> = OnceLock::new();
fn silent_route() -> Vec<SharedRoute> {
    SILENT.get().into_iter().cloned().collect()
}
/// Review of e7e8fce86, item 3: the round's flag is cleared when its probes
/// time out, and when a round panics, so a later wake still probes.
#[test]
fn a_round_that_times_out_or_panics_frees_the_next_wake() {
    let rounds: &'static Rounds = Box::leak(Box::new(Rounds::new()));
    let slot = SILENT.get_or_init(|| route(Answer::After(Duration::from_secs(60))));
    wake(rounds, silent_route, Duration::from_millis(300));
    assert!(
        eventually(Duration::from_secs(5), || generation(slot).is_none()),
        "two misses did not replace the silent route"
    );
    assert!(
        eventually(Duration::from_secs(3), || rounds.idle()),
        "a round that timed out blocks the next wake"
    );
    let panics = Rounds::new();
    assert!(panics.request());
    let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        run_rounds(&panics, || panic!("a round that panics"), MISS);
    }));
    assert!(run.is_err());
    assert!(
        panics.request(),
        "a round that panicked blocks the next wake"
    );
}

/// Review of ccda81d81: the app's own wake probe runs with the 15 s miss,
/// the process's rounds, and every shared route of the process. Checked
/// without probing, so no other test's route is touched.
#[test]
fn the_apps_wake_probe_runs_with_the_fifteen_second_miss_and_every_route() {
    let (rounds, routes, limit) = app();
    assert_eq!(limit, Duration::from_secs(15), "the app's miss");
    assert!(std::ptr::eq(rounds, &ROUNDS), "the app's rounds");
    let source = super::super::CatalogSource::remote(
        crate::tmux_ssh::SshTarget::parse("wake-wiring.invalid").unwrap(),
        None,
    );
    let super::super::CatalogSource::Remote(remote) = &source else {
        panic!("not remote")
    };
    assert!(
        routes()
            .iter()
            .any(|route| Arc::ptr_eq(route, &remote.route())),
        "the app's wake probe does not reach a shared route"
    );
}

static BURST: OnceLock<SharedRoute> = OnceLock::new();
static BURST_ROUNDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn burst_route() -> Vec<SharedRoute> {
    BURST_ROUNDS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    BURST.get().into_iter().cloned().collect()
}
/// Review of ccda81d81: a burst of three wakes during a round gives that
/// round and exactly one more, never a round per wake.
#[test]
fn a_burst_of_wakes_runs_one_round_and_one_more() {
    let rounds: &'static Rounds = Box::leak(Box::new(Rounds::new()));
    let slot = BURST.get_or_init(|| route(Answer::After(Duration::from_secs(1))));
    for _ in 0..3 {
        wake(rounds, burst_route, Duration::from_secs(5));
        thread::sleep(Duration::from_millis(100));
    }
    assert!(
        eventually(Duration::from_secs(6), || rounds.idle()),
        "the rounds never ended"
    );
    assert_eq!(
        BURST_ROUNDS.load(std::sync::atomic::Ordering::Acquire),
        2,
        "a round per wake"
    );
    end(slot);
}

/// How often a wake round would probe `route`.
pub(in super::super) fn every(route: &SharedRoute) -> usize {
    every_route()
        .iter()
        .filter(|known| Arc::ptr_eq(known, route))
        .count()
}
