//! Which machine an SSH destination leads to (#937): `spark`, `me@spark` and
//! `spark.local` can be one. ssh itself says (`ssh -G`), from the user's
//! config; nothing connects, and nothing is resolved by the app.
use super::{SshTarget, command, discovery};
use std::{
    fmt::Write,
    sync::{Mutex, PoisonError, atomic::AtomicBool},
    time::{Duration, Instant},
};

/// A config with a slow `Match exec` must not hold a connection up for long.
const LIMIT: Duration = Duration::from_secs(2);

struct Known {
    target: String,
    machine: String,
    /// The config may have changed since: ask again.
    stale: bool,
}
static KNOWN: Mutex<Vec<Known>> = Mutex::new(Vec::new());

/// The machine `target` leads to: user, host and port, and the way there. Two
/// destinations with the same answer are one machine and one account. `None`
/// when ssh never said.
pub(crate) fn machine(target: &SshTarget, cancelled: &AtomicBool) -> Option<String> {
    let known = |stale: bool| {
        let known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
        known
            .iter()
            .find(|known| known.target == target.as_str() && (stale || !known.stale))
            .map(|known| known.machine.clone())
    };
    if let Some(machine) = known(false) {
        return Some(machine);
    }
    let answer = discovery::execute(
        command::resolve_command(target),
        cancelled,
        Instant::now() + LIMIT,
        &mut discovery::Diagnostics::default(),
    );
    let Some(machine) = answer
        .ok()
        .and_then(|answer| identity(target, &String::from_utf8_lossy(&answer)))
    else {
        // No answer this time: what ssh said last still holds.
        return known(true);
    };
    let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
    known.retain(|known| known.target != target.as_str());
    known.push(Known {
        target: target.as_str().to_owned(),
        machine: machine.clone(),
        stale: false,
    });
    Some(machine)
}
/// Asks ssh again the next time: a name may lead elsewhere by now (#1016).
pub(crate) fn recheck(target: &SshTarget) {
    let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
    for known in known.iter_mut().filter(|k| k.target == target.as_str()) {
        known.stale = true;
    }
}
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
