//! Which machine an SSH destination leads to (#937): `spark`, `me@spark` and
//! `spark.local` can be one. ssh itself says (`ssh -G`), from the user's
//! config; nothing connects, and nothing is resolved by the app.
use super::{DiscoveryError, SshTarget, command, discovery};
use std::{
    fmt::Write,
    sync::{Mutex, PoisonError, atomic::AtomicBool},
    time::{Duration, Instant},
};

/// A config with a slow `Match exec` must not hold a connection up for long.
const LIMIT: Duration = Duration::from_secs(2);
/// Nor again and again: how long an ssh that ran out of time is not asked. One
/// that failed at once is, for its config may be fixed by now.
const SILENT: Duration = Duration::from_secs(300);
static UNANSWERED: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());

/// The machine `target` leads to: user, host and port, and the way there. Two
/// destinations with the same answer are one machine and one account. `None`
/// when ssh doesn't say. Read from the config each time (some 10 ms), for it
/// may have changed since (#1016): never keep an answer for a later tunnel.
pub(crate) fn machine(target: &SshTarget, cancelled: &AtomicBool) -> Option<String> {
    #[cfg(test)]
    if !command::fake::answers() {
        return None;
    }
    {
        let mut unanswered = UNANSWERED.lock().unwrap_or_else(PoisonError::into_inner);
        unanswered.retain(|(_, since)| since.elapsed() < SILENT);
        if unanswered.iter().any(|(known, _)| known == target.as_str()) {
            return None;
        }
    }
    let answer = discovery::execute(
        command::resolve_command(target),
        cancelled,
        Instant::now() + limit(),
        &mut discovery::Diagnostics::default(),
    );
    if matches!(answer, Err(DiscoveryError::Timeout)) {
        UNANSWERED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((target.as_str().to_owned(), Instant::now()));
    }
    identity(target, &String::from_utf8_lossy(&answer.ok()?))
}
/// A busy machine may take seconds to start a test's ssh, which is no slow
/// config: only the tests of the limit itself keep it.
fn limit() -> Duration {
    #[cfg(test)]
    if command::fake::patient() {
        return Duration::from_secs(60);
    }
    LIMIT
}
/// A person asks again: ssh is asked about `target`, or about every name, also
/// when it ran out of time a moment ago.
pub(crate) fn ask_again(target: Option<&SshTarget>) {
    UNANSWERED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .retain(|(known, _)| target.is_some_and(|target| known != target.as_str()));
}
/// Held by the tests that wait for a timeout or a refusal to be remembered,
/// and by those that have every one forgotten.
#[cfg(test)]
pub(crate) static TIMEOUTS: Mutex<()> = Mutex::new(());
fn identity(target: &SshTarget, config: &str) -> Option<String> {
    let value = |key: &str| {
        config
            .lines()
            .filter_map(|line| line.trim_end().split_once(' '))
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.trim())
    };
    let host = value("hostname")?.trim_end_matches('.').to_lowercase();
    let mut machine = format!("{} at {host} port {}", value("user")?, value("port")?);
    for key in ["proxyjump", "proxycommand", "hostkeyalias"] {
        if let Some(value) = value(key).filter(|value| *value != "none") {
            let _ = write!(machine, " {key} {value}");
            if value.contains("%n") {
                // The command gets the name as it was typed.
                let _ = write!(machine, " for {}", target.as_str());
            }
        }
    }
    Some(machine)
}

#[cfg(test)]
#[path = "machine_tests.rs"]
mod tests;
