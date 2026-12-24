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

#[test]
fn a_refused_machine_answers_the_same_until_a_person_asks_and_others_connect() {
    let parked = Parked::new();
    let host_key = TransportError::Discovery(DiscoveryError::HostKey(Said::default()));
    parked.note("a", &denied());
    parked.note("b", &host_key);
    parked.note("c", &TransportError::Timeout);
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
    let target = crate::tmux_ssh::SshTarget::parse("parked-machine.invalid").unwrap();
    let source = CatalogSource::remote(target, None);
    PARKED.note("parked-machine.invalid", &denied());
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
