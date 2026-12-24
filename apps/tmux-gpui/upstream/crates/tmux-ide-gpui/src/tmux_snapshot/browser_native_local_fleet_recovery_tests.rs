#![allow(clippy::unwrap_used)]
use super::*;
use herdr_client::tmux_daemon::CatalogWatchError;
fn failure() -> DaemonError {
    DaemonError::CatalogWatch(Box::new(CatalogWatchError::Timeout))
}
/// The backoff's ladder at both ends of its random range: the upper half of
/// 2, 4, 8… seconds, capped at 5 min, and it keeps going.
#[test]
fn an_unreachable_machine_is_retried_until_disconnected_with_a_capped_backoff() {
    for (r, expected) in [
        (0.0, [1, 2, 4, 8, 16, 32, 64, 128, 150, 150, 150, 150]),
        (1.0, [2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300, 300]),
    ] {
        let now = Instant::now();
        let mut retries = Retries::default();
        let mut incarnation = uuid::Uuid::new_v4();
        let mut delays = Vec::new();
        for count in 0..12u32 {
            retries.failed_with("remote", incarnation, &failure(), now, r);
            let delay = retries.wait(now).unwrap();
            delays.push(delay.as_secs());
            assert!(!retries.request(now + delay - Duration::from_millis(1)));
            assert!(retries.request(now + delay));
            assert!(retries.0["remote"].pending);
            assert_eq!(retries.0["remote"].count, count);
            assert!(!retries.request(now + delay));
            // Only the fresh registry continuation authorizes a new source.
            let attempt = retries.0.get_mut("remote").unwrap();
            incarnation = uuid::Uuid::new_v4();
            attempt.incarnation = incarnation;
            attempt.count += 1;
            attempt.pending = false;
        }
        assert_eq!(delays, expected, "r = {r}");
        assert!(retries.away("remote").is_some_and(|(at, _)| at == now));
        retries.success("remote", now);
        assert!(retries.away("remote").is_none());
        assert_eq!(retries.wait(now), None);
    }
}
#[test]
fn the_delay_never_exceeds_five_minutes() {
    // The Home stability plan the owner approved on 30 Nov 2026: up to
    // 5 min, and a new run only after 30 s connected.
    assert_eq!(MAX_DELAY, Duration::from_secs(300));
    assert_eq!(STABLE, Duration::from_secs(30));
    for count in [0, 5, 7, 8, 9, 16, 63, u32::MAX] {
        for r in [0.0, 0.5, 1.0, 2.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(delay(count, r) <= MAX_DELAY, "{count} {r}");
        }
    }
    assert_eq!(delay(0, 0.0), Duration::from_secs(1));
    assert_eq!(delay(0, 0.5), Duration::from_millis(1500));
    assert_eq!(delay(0, 1.0), Duration::from_secs(2));
    assert_eq!(delay(20, 0.5), Duration::from_secs(225));
    assert_eq!(MAX_DELAY, Duration::from_secs(300));
}
/// Two machines that fail at the same moment are not tried in lockstep:
/// production picks each delay at random within its range.
#[test]
fn the_production_delay_is_jittered_within_its_range() {
    let now = Instant::now();
    let mut seen = BTreeSet::new();
    for _ in 0..64 {
        let mut retries = Retries::default();
        retries.failed("remote", uuid::Uuid::new_v4(), &failure(), now);
        let wait = retries.wait(now).unwrap();
        assert!(wait >= Duration::from_secs(1) && wait <= Duration::from_secs(2));
        seen.insert(wait);
    }
    assert!(seen.len() > 1, "every delay was {seen:?}");
}
/// The machine's run of failures, as the recovery takes it: failed with `r`,
/// then the due try started at a new incarnation.
fn fail_and_try(retries: &mut Retries, incarnation: &mut uuid::Uuid, now: Instant, r: f64) {
    retries.failed_with("remote", *incarnation, &failure(), now, r);
    let due = retries.0["remote"].due.unwrap();
    assert!(retries.request(due));
    let attempt = retries.0.get_mut("remote").unwrap();
    *incarnation = uuid::Uuid::new_v4();
    attempt.incarnation = *incarnation;
    attempt.count += 1;
    attempt.pending = false;
}
/// A machine that flaps (back for less than 30 s, then gone again) keeps
/// backing off instead of starting over at the shortest delay.
#[test]
fn a_machine_back_for_less_than_30_s_continues_its_backoff() {
    let start = Instant::now();
    let mut retries = Retries::default();
    let mut incarnation = uuid::Uuid::new_v4();
    for _ in 0..4 {
        fail_and_try(&mut retries, &mut incarnation, start, 0.0);
    }
    let back = start + Duration::from_secs(20);
    retries.success("remote", back);
    assert!(retries.away("remote").is_none(), "away while connected");
    assert_eq!(retries.wait(back), None, "a try is due while connected");
    let again = back + STABLE - Duration::from_millis(1);
    assert!(!retries.request(again));
    retries.failed_with("remote", incarnation, &failure(), again, 0.0);
    assert_eq!(retries.0["remote"].count, 4);
    assert_eq!(retries.wait(again), Some(Duration::from_secs(16)));
    assert!(
        retries.away("remote").is_some_and(|(at, _)| at == start),
        "the run of failures started over"
    );
}
/// A machine connected for 30 s or more starts a new run: the shortest
/// delay again, and it is away since the new failure.
#[test]
fn a_machine_stable_for_30_s_starts_its_backoff_over() {
    let start = Instant::now();
    let mut retries = Retries::default();
    let mut incarnation = uuid::Uuid::new_v4();
    for _ in 0..4 {
        fail_and_try(&mut retries, &mut incarnation, start, 0.0);
    }
    let back = start + Duration::from_secs(20);
    retries.success("remote", back);
    let again = back + STABLE;
    retries.failed_with("remote", incarnation, &failure(), again, 0.0);
    assert_eq!(retries.0["remote"].count, 0);
    assert_eq!(retries.wait(again), Some(Duration::from_secs(1)));
    assert!(retries.away("remote").is_some_and(|(at, _)| at == again));
}
/// A machine that answers before its try is due is not tried: the due try is
/// cancelled, and so is a try already waiting for the registry read.
#[test]
fn a_machine_that_answers_cancels_its_try() {
    let now = Instant::now();
    let incarnation = uuid::Uuid::new_v4();
    let mut retries = Retries::default();
    retries.failed_with("remote", incarnation, &failure(), now, 0.0);
    retries.success("remote", now + Duration::from_millis(100));
    assert_eq!(retries.wait(now), None, "a try is still due");
    assert!(!retries.request(now + Duration::from_secs(10)));
    let mut retries = Retries::default();
    retries.failed_with("remote", incarnation, &failure(), now, 0.0);
    assert!(retries.request(now + Duration::from_secs(1)));
    retries.success("remote", now + Duration::from_secs(1));
    assert!(!retries.0["remote"].pending, "the waiting try still runs");
}
/// An entry stable for 30 s is dropped; a younger one is kept.
#[test]
fn a_stable_machine_is_forgotten_after_30_s() {
    let start = Instant::now();
    let mut retries = Retries::default();
    let mut incarnation = uuid::Uuid::new_v4();
    fail_and_try(&mut retries, &mut incarnation, start, 0.0);
    retries.success("remote", start);
    retries.success("remote", start + Duration::from_secs(10));
    assert!(!retries.request(start + STABLE - Duration::from_millis(1)));
    assert!(retries.0.contains_key("remote"));
    assert!(!retries.request(start + STABLE));
    assert!(retries.0.is_empty());
}
#[test]
fn replacement_disconnect_and_authority_loss_revoke_pending_recovery() {
    let now = Instant::now();
    let incarnation = uuid::Uuid::new_v4();
    let mut retries = Retries::default();
    let labels = BTreeMap::from([("remote".into(), ("Remote".into(), incarnation))]);
    retries.failed("remote", incarnation, &failure(), now);
    retries.retain(&labels, &BTreeSet::new());
    assert_eq!(retries.0.len(), 1);
    retries.retain(&labels, &BTreeSet::from(["remote".into()]));
    assert!(retries.0.is_empty());
    retries.failed("remote", uuid::Uuid::new_v4(), &failure(), now);
    retries.retain(&labels, &BTreeSet::new());
    assert!(retries.0.is_empty());
    retries.failed("remote", incarnation, &failure(), now);
    retries.retain(&BTreeMap::new(), &BTreeSet::new());
    assert!(retries.0.is_empty());
}
#[test]
fn security_and_protocol_errors_never_schedule_recovery() {
    let mut retries = Retries::default();
    let inc = uuid::Uuid::new_v4();
    for error in [
        DaemonError::IdentityChanged,
        DaemonError::RecordSecurity,
        DaemonError::RequestStatus(401),
        DaemonError::ResourceFormat,
        DaemonError::Retired,
    ] {
        retries.failed("remote", inc, &failure(), Instant::now());
        retries.failed("remote", inc, &error, Instant::now());
        assert!(retries.0.is_empty());
    }
    #[cfg(unix)]
    {
        use herdr_client::tmux_ssh::{DiscoveryError, TransportError, TunnelError};
        for error in [
            TransportError::Discovery(DiscoveryError::Authentication(Default::default())),
            TransportError::Tunnel(TunnelError::HostKey(Default::default())),
        ] {
            assert!(!transient(&DaemonError::Remote(Box::new(error))));
        }
    }
}

#[test]
fn abrupt_socket_eof_is_transient_but_other_websocket_protocol_errors_are_not() {
    use tungstenite::{Error as SocketError, error::ProtocolError};
    let error = |kind| {
        DaemonError::CatalogWatch(Box::new(CatalogWatchError::Socket(Box::new(
            SocketError::Protocol(kind),
        ))))
    };
    assert!(transient(&error(
        ProtocolError::ResetWithoutClosingHandshake
    )));
    assert!(!transient(&error(ProtocolError::SendAfterClosing)));
}

#[test]
fn http_timeout_recovers_but_http_unauthorized_does_not() {
    assert!(transient(&DaemonError::Network(ureq::Error::Timeout(
        ureq::Timeout::Global
    ))));
    assert!(!transient(&DaemonError::Network(ureq::Error::StatusCode(
        401
    ))));
}

/// r4 review (e): a machine ssh says it can't reach is retried with the same
/// capped backoff; an unrecognised ssh exit, auth and host keys are not.
#[cfg(unix)]
#[test]
fn an_unreachable_machine_is_retried_and_an_unknown_ssh_exit_is_not() {
    use herdr_client::tmux_ssh::{DiscoveryError, TransportError};
    let remote = |error| DaemonError::Remote(Box::new(TransportError::Discovery(error)));
    assert!(transient(&remote(DiscoveryError::Unreachable(
        Default::default()
    ))));
    for fatal in [
        DiscoveryError::Exit(Default::default()),
        DiscoveryError::Authentication(Default::default()),
        DiscoveryError::HostKey(Default::default()),
        DiscoveryError::MissingCli,
    ] {
        assert!(!transient(&remote(fatal)));
    }
    let now = Instant::now();
    let mut retries = Retries::default();
    retries.failed_with(
        "remote",
        uuid::Uuid::new_v4(),
        &remote(DiscoveryError::Unreachable(Default::default())),
        now,
        0.0,
    );
    assert_eq!(retries.wait(now), Some(Duration::from_secs(1)));
}

/// review-chrome #360, retry-while-pending: a repeat failure before the try
/// is due never pushes the try later.
#[test]
fn a_repeat_failure_does_not_postpone_a_scheduled_try() {
    let now = Instant::now();
    let incarnation = uuid::Uuid::new_v4();
    let mut retries = Retries::default();
    retries.failed_with("remote", incarnation, &failure(), now, 0.0);
    retries.failed_with(
        "remote",
        incarnation,
        &failure(),
        now + Duration::from_millis(900),
        1.0,
    );
    assert_eq!(retries.wait(now), Some(Duration::from_secs(1)));
}

/// #887: a daemon that restarts closes its lane with a Close frame. That
/// close is retried like a dropped link; a protocol or identity failure is not.
#[test]
fn a_daemon_closing_its_lane_is_transient() {
    use herdr_client::tmux_daemon::CatalogEventError;
    let watch = |error| DaemonError::CatalogWatch(Box::new(error));
    assert!(transient(&watch(CatalogWatchError::Closed)));
    assert!(!transient(&watch(CatalogWatchError::Protocol(
        CatalogEventError::Frame
    ))));
}
#[cfg(unix)]
#[path = "browser_native_local_fleet_refresh_tests.rs"]
mod refresh;
