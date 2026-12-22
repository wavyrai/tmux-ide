#![allow(clippy::unwrap_used)]
//! Card #1009: in the background, a read of the agent rows that is due waits
//! for the window to come back or for a daemon's notice. The due time must
//! not wake the actor. On main `Gate::wait` kept returning 0 once the time
//! had passed, so the actor never parked: one core while the window stayed
//! in the background with a remote whose push was lost.
use super::quiet_link_fixture::{presence, window};
use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

/// Home's agent rows on a daemon without push, in the background, with a
/// read due a second ago: a remote whose route dropped.
fn held() -> Local {
    let (mut local, _events) = window(false);
    local.agents = tests::ready();
    local.agents.catalog = local.agents.contexts.clone();
    local.agents.catalog_total = 1;
    local.state.home_agents = Some(local.agents.publication());
    presence(&mut local, false);
    local.agents.pushed = false;
    local.agents.cycle = false;
    local.agents.due = Some(Instant::now() - Duration::from_secs(1));
    std::mem::forget(_events);
    local
}

fn reading(local: &Local) -> bool {
    local.agents.cycle || local.agents.pool.busy()
}

#[test]
fn a_held_read_is_no_wake_up_time() {
    let mut local = held();
    local.agent_tick().unwrap();
    assert!(!reading(&local), "a timer read ran in the background");
    assert!(local.agents.due.is_some(), "the due read was dropped");
    assert_eq!(
        local.agents.wait(),
        None,
        "the passed due time still wakes the actor in the background"
    );
}

/// In the front the 5 s re-read still wakes the actor: only a held read
/// stops counting.
#[test]
fn in_the_front_the_timer_still_wakes_the_actor() {
    let mut local = held();
    presence(&mut local, true);
    local.agents.due = Some(Instant::now() + Duration::from_secs(5));
    local.agent_tick().unwrap();
    assert!(
        local
            .agents
            .wait()
            .is_some_and(|wait| wait > Duration::ZERO),
        "the front's re-read timer no longer wakes the actor"
    );
}

/// In the background a daemon that pushes still reads on its timer: a due
/// left from when push was lost, before push came back. That read is not
/// held, so its time still wakes the actor.
#[test]
fn with_push_the_background_timer_still_wakes_the_actor() {
    let mut local = held();
    local.agents.pushed = true;
    local.agents.due = Some(Instant::now() + Duration::from_secs(5));
    local.agent_tick().unwrap();
    assert!(
        local
            .agents
            .wait()
            .is_some_and(|wait| wait > Duration::ZERO),
        "a read that may run in the background no longer wakes the actor"
    );
}

#[test]
fn coming_to_the_front_runs_the_held_read() {
    let mut local = held();
    local.agent_tick().unwrap();
    presence(&mut local, true);
    local.agent_tick().unwrap();
    assert!(reading(&local), "the held read did not run in the front");
}

#[test]
fn a_daemon_notice_runs_the_held_read_in_the_background() {
    let mut local = held();
    local.agent_tick().unwrap();
    let pushing: std::collections::BTreeSet<String> = local
        .agents
        .contexts
        .iter()
        .map(|c| c.machine.clone())
        .collect();
    // The push watch unparks the actor (`watch.rs`); its next tick reads.
    local.agents.pushed(&pushing, true);
    local.agent_tick().unwrap();
    assert!(reading(&local), "a notice did not read in the background");
}

/// The actor on its own thread, as the app runs it. While the read is held
/// it parks: on main it ran a turn after turn. A presence command, which
/// unparks it (`Commands::send`), runs the read in that turn; the actor then
/// parks again with nothing left to do, so the test lets it return by closing
/// the mailbox, which ends the next turn before any tick.
#[test]
fn the_actor_parks_while_held_and_the_front_wakes_it() {
    let local = held();
    let revision = local.presence_revision + 1;
    let turns = Arc::new(AtomicUsize::new(0));
    let counted = turns.clone();
    let (sender, input) = mpsc::sync_channel::<Command>(4);
    let (done, outcome) = mpsc::channel();
    let actor = std::thread::spawn(move || {
        let mut local = local;
        let mut read_in_background = false;
        loop {
            let ended = local.turn(&input).unwrap().is_some();
            counted.fetch_add(1, Ordering::SeqCst);
            read_in_background |= !local.foreground && reading(&local);
            if ended || reading(&local) && local.foreground {
                let _ = done.send((reading(&local), read_in_background));
                return;
            }
        }
    });
    std::thread::sleep(Duration::from_millis(300));
    let idle = turns.load(Ordering::SeqCst);
    assert!(
        idle < 50,
        "the actor ran {idle} turns in 300 ms with nothing to do: it spins"
    );
    let commands = watch::Commands::new(sender, actor.thread().clone());
    commands
        .send(Command::Presence {
            active: true,
            revision,
        })
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let woken = turns.load(Ordering::SeqCst) - idle;
    drop(commands);
    let (read, read_in_background) = outcome.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(!read_in_background, "a timer read ran in the background");
    assert!(read, "coming to the front did not run the held read");
    assert!(
        woken < 50,
        "the actor ran {woken} turns after the read began"
    );
}
