#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_daemon::CatalogSource;
use std::{
    sync::{Arc, atomic::AtomicBool},
    time::{Duration, Instant},
};

fn denied() -> TransportError {
    TransportError::Tunnel(TunnelError::Authentication(Said::from_stderr(
        b"Permission denied (publickey).",
    )))
}

fn locked() -> TransportError {
    TransportError::Discovery(DiscoveryError::Authentication(Said::from_stderr(
        b"sign_and_send_pubkey: signing failed for ED25519 \"/k\" from agent: agent refused operation\r\nme@spark: Permission denied (publickey).",
    )))
}
fn host_key() -> TransportError {
    TransportError::Discovery(DiscoveryError::HostKey(Said::default()))
}
fn unreachable() -> TransportError {
    TransportError::Discovery(DiscoveryError::Unreachable(Said::default()))
}
fn fail(parked: &Parked, target: &str, error: TransportError) {
    parked.note::<()>(target, &Err(error));
}

/// The owner's rule: one try per wake, network change or return to the app
/// for a refused sign-in, none for a host key.
#[test]
fn a_refused_sign_in_gets_one_try_and_a_host_key_none() {
    let parked = Parked::new();
    fail(&parked, "key", denied());
    fail(&parked, "agent", locked());
    fail(&parked, "host", host_key());
    parked.try_once(Duration::from_secs(10));
    assert!(parked.check("key").is_err(), "tried within the same change");
    for _ in 0..2 {
        // Two events before anything tried are still one try.
        parked.try_once(Duration::ZERO);
        parked.try_once(Duration::ZERO);
        for target in ["key", "agent"] {
            assert!(parked.check(target).is_ok(), "{target} got no try");
            assert!(parked.check(target).is_err(), "{target} got a second try");
        }
        assert!(parked.check("host").is_err(), "a host key was tried again");
        fail(&parked, "key", denied());
        assert!(parked.check("key").is_err());
    }
}
#[test]
fn the_one_try_ends_as_ssh_ended() {
    let parked = Parked::new();
    let attempt = |result: Result<(), TransportError>| {
        fail(&parked, "a", denied());
        parked.try_once(Duration::ZERO);
        assert!(parked.check("a").is_ok());
        parked.note("a", &result);
        parked.check("a").is_ok()
    };
    assert!(attempt(Ok(())), "parked after it connected");
    // The network was not up yet: nothing was refused.
    assert!(attempt(Err(unreachable())));
    // Perhaps an agent asked and nobody was there: don't ask again and again.
    assert!(!attempt(Err(TransportError::Timeout)));
    assert!(!attempt(Err(locked())));
    assert!(!attempt(Err(host_key())));
}
#[test]
fn a_locked_agent_is_not_the_machines_refusal() {
    let refusal = |error| Error::Remote(Box::new(error)).ssh_refusal();
    assert_eq!(refusal(locked()), Some(SshRefusal::AgentLocked));
    assert_eq!(refusal(denied()), Some(SshRefusal::SignIn));
    // Parked, it still says so.
    let parked = Parked::new();
    fail(&parked, "a", locked());
    let error = parked.check("a").unwrap_err();
    assert_eq!(refusal(error), Some(SshRefusal::AgentLocked));
}

#[test]
fn a_refused_machine_answers_the_same_until_a_person_asks_and_others_connect() {
    let parked = Parked::new();
    // Also when only the forward found the key changed, after discovery.
    let host_key = TransportError::Tunnel(TunnelError::HostKey(Said::default()));
    fail(&parked, "a", denied());
    fail(&parked, "b", host_key);
    fail(&parked, "c", TransportError::Timeout);
    let refusal = |target: &str| {
        let error = parked.check(target).err()?;
        let error = Error::Remote(Box::new(error));
        Some((error.ssh_refusal(), error.ssh_said().map(str::to_owned)))
    };
    assert_eq!(
        refusal("a"),
        Some((
            Some(SshRefusal::SignIn),
            Some("Permission denied (publickey).".into())
        ))
    );
    assert_eq!(refusal("b"), Some((Some(SshRefusal::HostKey), None)));
    assert_eq!(refusal("c"), None, "a slow machine was parked");
    assert_eq!(refusal("d"), None);
    parked.clear();
    assert_eq!(refusal("a"), None);
}
/// Every lane of the app discovers through a source: none of them starts ssh
/// for a parked machine.
#[test]
fn discovery_of_a_parked_machine_fails_at_once_without_ssh() {
    // Other tests let every parked machine try again.
    let _alone = (crate::tmux_ssh::TIMEOUTS.lock()).unwrap_or_else(PoisonError::into_inner);
    let target = crate::tmux_ssh::SshTarget::parse("parked-machine.invalid").unwrap();
    let source = CatalogSource::remote(target, None);
    fail(&PARKED, "ssh:parked-machine.invalid", denied());
    let started = Instant::now();
    for _ in 0..20 {
        let error = source
            .discover(&Arc::new(AtomicBool::new(false)))
            .err()
            .unwrap();
        assert_eq!(error.ssh_refusal(), Some(SshRefusal::SignIn));
    }
    assert!(started.elapsed() < Duration::from_millis(200));
}
