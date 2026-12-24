//! #936: a saved machine whose connection failed says why, wherever it shows.
#![allow(clippy::unwrap_used)]
use super::reconnect::tests::{
    always::{build_machine, stopped_saved_machine},
    fixture,
};
use super::*;
use crate::tmux_snapshot::connection::{Act, card, jargon};
use herdr_client::tmux_daemon::Error as DaemonError;
use herdr_client::tmux_ssh::{DiscoveryError, Error as SshError, RemoteFailure, TransportError};

fn remote(error: TransportError) -> DaemonError {
    DaemonError::Remote(Box::new(error))
}
fn descriptor(error: SshError) -> TransportError {
    TransportError::Discovery(DiscoveryError::Descriptor(error))
}
/// Every way from the discovery to the forward can fail, and a word of what
/// the user reads for it.
fn failures() -> Vec<(TransportError, &'static str)> {
    vec![
        (TransportError::Timeout, "didn't answer"),
        (
            TransportError::Tunnel(herdr_client::tmux_ssh::TunnelError::Exited(
                Default::default(),
            )),
            "SSH ended",
        ),
        (
            TransportError::Discovery(DiscoveryError::MissingCli),
            "not found",
        ),
        (
            TransportError::Discovery(DiscoveryError::Timeout),
            "in time",
        ),
        (
            TransportError::Discovery(DiscoveryError::Exit(Default::default())),
            "SSH ended",
        ),
        (
            TransportError::Discovery(DiscoveryError::Unreachable(Default::default())),
            "Cannot reach",
        ),
        (descriptor(SshError::Descriptor), "can't read"),
        (descriptor(SshError::Incompatible(5)), "Update"),
        (
            descriptor(SshError::Remote(RemoteFailure::DaemonMissing)),
            "isn't running",
        ),
        (
            descriptor(SshError::Remote(RemoteFailure::Unavailable)),
            "didn't answer",
        ),
    ]
}

#[test]
fn every_failure_between_discovery_and_forward_says_why_on_home() {
    for (error, says) in failures() {
        let name = format!("{error:?}");
        let (mut local, _events) = stopped_saved_machine();
        local.stage_failed(Stage::Servers, &remote(error)).unwrap();
        let status = local.state.status.clone();
        assert!(status.contains(says), "{name}: {status}");
        assert_eq!(jargon(&status), None, "{name}: {status}");
        // It still looks for the machine by itself, as before.
        assert!(local.home.quiet.wait(Instant::now()).is_some(), "{name}");
    }
}
fn explained(error: TransportError) -> DaemonError {
    remote(TransportError::Explained {
        error: Box::new(error),
        notice: herdr_client::tmux_ssh::Notice::read(
            &[b"channel 2: open failed: connect failed: Connection refused"],
            br#"{"ts":"2026-10-25T02:03:04.567Z","level":"error","component":"tmux","msg":"authToken=abc lost","err":"private"}"#,
            &[],
        ),
    })
}
#[test]
fn the_card_shows_what_ssh_and_the_machine_said() {
    let (mut local, _events) = stopped_saved_machine();
    local
        .stage_failed(Stage::Servers, &explained(TransportError::Timeout))
        .unwrap();
    let mut state = local.state.clone();
    state.act = home_recovery::act(None, &state);
    assert_eq!(state.act, Some(Act::SshFailed));
    let card = card(&state, true).unwrap();
    assert!(card.detail.contains("didn't answer"));
    let log = card.log.unwrap();
    assert!(log.contains("Connection refused"), "{log}");
    assert!(
        log.ends_with("2026-10-25T02:03:04Z error tmux: authToken=[redacted] lost"),
        "{log}"
    );
    // Another reason for the next failure replaces it all.
    local
        .quiet_failed(&remote(TransportError::Discovery(
            DiscoveryError::MissingCli,
        )))
        .unwrap();
    assert!(local.state.status.contains("not found"));
    assert_eq!(local.state.ssh_failure.as_ref().unwrap().details, None);
}
#[test]
fn a_home_that_lost_its_machine_says_why_after_a_few_tries() {
    let (mut local, _events) = stopped_saved_machine();
    local.state.home_phase = HomePhase::Live;
    let act = |local: &Local| {
        let mut state = local.state.clone();
        state.reconnect_attempt = local.home.attempt();
        home_recovery::act(None, &state)
    };
    local
        .home_catalog_failed(explained(TransportError::Timeout))
        .unwrap();
    assert_eq!(act(&local), None, "a short drop stays quiet");
    for _ in 0..4 {
        local.home.retry_now(Instant::now());
        local.home_recovery_tick().unwrap();
        local.stage = None;
        local
            .home_catalog_failed(explained(TransportError::Timeout))
            .unwrap();
    }
    assert_eq!(act(&local), Some(Act::SshFailed));
    local.home_recovered();
    assert!(local.state.ssh_failure.is_none());
}
#[test]
fn a_reconnecting_session_keeps_the_reason_of_its_last_try() {
    let (mut local, _events) = fixture();
    local.selected_profile = Some(build_machine());
    local.reconnect_start().unwrap();
    local
        .stage_failed(Stage::Servers, &explained(TransportError::Timeout))
        .unwrap();
    let failure = local.state.ssh_failure.clone().unwrap();
    assert!(failure.words.contains("didn't answer"));
    assert!(failure.details.unwrap().contains("Connection refused"));
    assert_eq!(local.state.act, None);
}
