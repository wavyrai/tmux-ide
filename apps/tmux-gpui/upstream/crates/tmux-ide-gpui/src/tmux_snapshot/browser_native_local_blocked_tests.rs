//! #935: a machine that refuses the SSH sign-in, or whose host key ssh can't
//! confirm, is not tried again until a person asks.
#![allow(clippy::unwrap_used)]
use super::reconnect::tests::{always::stopped_saved_machine, fixture};
use super::*;
use crate::tmux_snapshot::connection::Act;
use herdr_client::tmux_daemon::Error as DaemonError;
use herdr_client::tmux_ssh::{DiscoveryError, Said, TransportError};

fn refused(said: &str) -> DaemonError {
    let said = Said::from_stderr(said.as_bytes());
    let error = if said.line().is_some_and(|line| line.starts_with("Host key")) {
        DiscoveryError::HostKey(said)
    } else {
        DiscoveryError::Authentication(said)
    };
    DaemonError::Remote(Box::new(TransportError::Discovery(error)))
}
const REFUSED: [&str; 2] = [
    "Permission denied (publickey).",
    "Host key verification failed.",
];

#[test]
fn a_refused_sign_in_or_host_key_stops_a_sessions_reconnect_until_retry() {
    for said in REFUSED {
        let (mut local, _events) = fixture();
        local.reconnect_start().unwrap();
        local.recovery.as_mut().unwrap().make_due();
        local.reconnect_tick().unwrap();
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        assert!(
            !local.recovery.as_ref().is_some_and(|r| r.waiting()),
            "{said}: another try is scheduled"
        );
        assert!(local.stage.is_none(), "{said}");
        // Time and a window that comes to the front change nothing.
        local.reconnect_tick().unwrap();
        for active in [false, true] {
            let revision = local.presence_revision + 1;
            local
                .command(Command::Presence { active, revision })
                .unwrap();
        }
        local.reconnect_tick().unwrap();
        assert!(local.stage.is_none(), "{said}: tried again by itself");
        // The person's Retry does.
        let request = local.state.request;
        local.command(Command::RetryReconnect { request }).unwrap();
        local.reconnect_tick().unwrap();
        assert!(local.stage.is_some(), "{said}: Retry did nothing");
    }
}
#[test]
fn a_home_that_ssh_refused_is_not_loaded_again_by_itself() {
    for said in REFUSED {
        let (mut local, _events) = fixture();
        local.active = None;
        local.state.surface = Surface::Home;
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        assert!(local.home.quiet.wait(Instant::now()).is_none(), "{said}");
        assert!(local.state.status.contains("Terminal"), "{said}");
        // A quiet try that finds it out stops the same way.
        local.unavailable_retrying("away").unwrap();
        local.quiet_failed(&refused(said)).unwrap();
        assert!(local.home.quiet.wait(Instant::now()).is_none(), "{said}");
        assert!(local.state.status.contains("Terminal"), "{said}");
        // So does a live Home that lost its machine.
        local.state.home_phase = HomePhase::Live;
        local.home_catalog_failed(refused(said)).unwrap();
        assert!(!local.home.active(), "{said}: Home is still retrying");
        assert!(local.home.fault().is_some(), "{said}");
    }
}
/// Many windows that lost one machine together must not try it together.
#[test]
fn the_waits_of_a_reconnect_are_spread_and_stay_under_their_ceiling() {
    for (attempts, ceiling) in [(1, 250), (2, 500), (3, 1_000), (7, 16_000), (30, 30_000)] {
        let waits: Vec<_> = (0..64)
            .map(|_| reconnect::Recovery::remote_wait(attempts).as_millis())
            .collect();
        assert!(
            waits.iter().all(|w| (ceiling / 2..=ceiling).contains(w)),
            "after {attempts} tries: {waits:?}"
        );
        assert!(waits.iter().any(|w| *w != waits[0]), "no jitter: {waits:?}");
    }
}

#[test]
fn the_words_are_plain_and_say_what_to_do() {
    for words in [blocked::SIGN_IN, blocked::HOST_KEY] {
        assert_eq!(crate::tmux_snapshot::connection::jargon(words), None);
        assert!(words.ends_with("then retry."));
    }
}
/// A saved machine of its own name, selected on a live Home.
fn selected_machine() -> (Local, mpsc::Receiver<Incoming>, CatalogSource) {
    let (mut local, events) = stopped_saved_machine();
    let name = format!("machine-{}.invalid", uuid::Uuid::new_v4().simple());
    let target = herdr_client::tmux_ssh::SshTarget::parse(&name).unwrap();
    let source = CatalogSource::remote(target, None);
    local.sources = NativeOwner::new(source.clone());
    (local, events, source)
}
/// #937, review of 9d30f1c16: a different machine answered under this name.
/// Only a person who asks again after Home said so gets it.
#[test]
fn a_different_machine_is_taken_only_when_a_person_asks_again() {
    let (mut local, _events, source) = selected_machine();
    let request = local.state.request;
    source.refuse_machine_fixture();
    for active in [false, true] {
        let revision = local.presence_revision + 1;
        local
            .command(Command::Presence { active, revision })
            .unwrap();
    }
    local
        .command(Command::Home {
            request: request + 1,
        })
        .unwrap();
    assert!(source.machine_refused(), "taken without a person's word");
    let request = request + 2;
    local.command(Command::Refresh { request }).unwrap();
    assert!(!source.machine_refused(), "Refresh did not take it");
    source.refuse_machine_fixture();
    local.command(Command::RetryReconnect { request }).unwrap();
    assert!(!source.machine_refused(), "Retry did not take it");
}
#[test]
fn a_live_home_whose_machine_became_another_stops_and_says_so() {
    let (mut local, _events, _) = selected_machine();
    local.state.home_phase = HomePhase::Live;
    let error = DaemonError::Remote(Box::new(TransportError::Discovery(
        DiscoveryError::Descriptor(herdr_client::tmux_ssh::Error::Environment),
    )));
    local.home_catalog_failed(error).unwrap();
    assert!(!local.home.active(), "Home tries the other machine again");
    assert_eq!(
        home_recovery::act(local.home.fault(), &local.state),
        Some(Act::SshIdentity)
    );
}
