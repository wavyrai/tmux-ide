//! Machines that refused the SSH sign-in, whose host key ssh can't confirm, or
//! whose name ssh gives changing answers for (cards #935, #937). Trying again changes nothing until a person does something, and
//! a server may lock out an address that keeps failing. So such a machine is
//! parked: every later discovery of it, by any window or lane, gets the same
//! answer without starting ssh, until [`retry_parked_machines`]. All
//! but a host key also get one try from [`retry_sign_ins_once`].
use super::Error;
use crate::tmux_ssh::{DiscoveryError, Said, TransportError, TunnelError};
use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

/// Why ssh won't connect until a person does something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SshRefusal {
    /// The machine refused every sign-in method ssh tried.
    SignIn,
    /// This Mac's ssh agent would not use its key: it is locked.
    AgentLocked,
    /// ssh can't confirm the machine's host key, or it changed.
    HostKey,
    /// ssh's config leads somewhere else each time it is asked, also right
    /// after the tunnel opened: every attempt costs connections and none stays.
    Unsettled,
}
impl SshRefusal {
    fn of(error: &TransportError) -> Option<(Self, Said)> {
        match error.cause() {
            TransportError::Discovery(DiscoveryError::Authentication(said))
            | TransportError::Tunnel(TunnelError::Authentication(said)) => {
                let locked = said.agent_refused();
                Some((
                    if locked {
                        Self::AgentLocked
                    } else {
                        Self::SignIn
                    },
                    said.clone(),
                ))
            }
            TransportError::Discovery(DiscoveryError::HostKey(said))
            | TransportError::Tunnel(TunnelError::HostKey(said)) => {
                Some((Self::HostKey, said.clone()))
            }
            TransportError::Discovery(DiscoveryError::Unsettled) => {
                Some((Self::Unsettled, Said::default()))
            }
            _ => None,
        }
    }
}
impl Error {
    /// Set when ssh refused to connect in a way only a person can change:
    /// nothing may try the machine again by itself, but for the one try
    /// [`retry_sign_ins_once`] allows.
    pub fn ssh_refusal(&self) -> Option<SshRefusal> {
        match self {
            Self::Remote(error) => SshRefusal::of(error).map(|(refusal, _)| refusal),
            _ => None,
        }
    }
}

struct Entry {
    /// `Route::key` of the machine.
    key: String,
    refusal: SshRefusal,
    said: Said,
    /// When ssh was refused.
    since: Instant,
    /// The next discovery may start ssh, once.
    trial: bool,
}
/// The refusals by the key of the way to the machine.
pub(super) struct Parked(Mutex<Vec<Entry>>);
pub(super) static PARKED: Parked = Parked::new();
impl Parked {
    const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }
    fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// The refusal `key` is parked on, as its discovery failed with it.
    /// `Ok` means ssh starts now: it takes the one try, if there is one.
    pub(super) fn check(&self, key: &str) -> Result<(), TransportError> {
        let mut entries = self.entries();
        let Some(entry) = entries.iter_mut().find(|entry| entry.key == key) else {
            return Ok(());
        };
        if std::mem::take(&mut entry.trial) {
            return Ok(());
        }
        let said = entry.said.clone();
        Err(TransportError::Discovery(match entry.refusal {
            SshRefusal::SignIn | SshRefusal::AgentLocked => DiscoveryError::Authentication(said),
            SshRefusal::HostKey => DiscoveryError::HostKey(said),
            SshRefusal::Unsettled => DiscoveryError::Unsettled,
        }))
    }
    /// How the ssh that [`Self::check`] let start ended. A refusal parks
    /// `key`. A machine that let ssh in is free again, and so is one ssh
    /// could not reach: it refused nothing, so its one try is still to come.
    /// Anything else (no answer in time, perhaps an agent that waits for a
    /// person) leaves it parked.
    pub(super) fn note<T>(&self, key: &str, result: &Result<T, TransportError>) {
        let refused = result.as_ref().err().and_then(SshRefusal::of);
        let reached = !matches!(
            result.as_ref().map_err(TransportError::cause),
            Err(TransportError::Discovery(DiscoveryError::Unreachable(_)))
        );
        if refused.is_none() && result.is_err() && reached {
            return;
        }
        let mut entries = self.entries();
        entries.retain(|entry| entry.key != key);
        if let Some((refusal, said)) = refused {
            entries.push(Entry {
                key: key.to_owned(),
                refusal,
                said,
                since: Instant::now(),
                trial: false,
            });
        }
    }
    /// One more try for each, except those refused within `settle`. Never for a
    /// host key.
    fn try_once(&self, settle: Duration) {
        for entry in self.entries().iter_mut() {
            entry.trial |= entry.refusal != SshRefusal::HostKey && entry.since.elapsed() >= settle;
        }
    }
    fn clear(&self) {
        self.entries().clear();
    }
}
/// A person asked to connect again: the next discovery of every parked
/// machine starts ssh, and asks it where each name leads. Never call it for a
/// retry the app makes by itself.
pub fn retry_parked_machines() {
    PARKED.clear();
    crate::tmux_ssh::ask_again(None);
}
/// The Mac woke, its network changed, or a person came back to the app: they
/// may have unlocked a key or plugged one in, and a rule of ssh's config may
/// depend on the network, so each parked machine gets one new try, but for a
/// host key. One change of network is told several times
/// within seconds: `settle` keeps a refusal that recent from being tried again.
pub fn retry_sign_ins_once(settle: Duration) {
    PARKED.try_once(settle);
}
/// What the SSH destination `target` is filed under.
fn fixture_key(target: &str) -> String {
    super::Route::parse(target).map_or_else(|_| target.to_owned(), |route| route.key())
}
/// Parks a machine as its refusal would, for the app's tests, which have no ssh.
#[doc(hidden)]
pub fn park_machine_fixture(target: &str, error: TransportError) {
    PARKED.note::<()>(&fixture_key(target), &Err(error));
}
/// Whether a discovery of `target` would start ssh now. Takes no try.
#[doc(hidden)]
pub fn machine_parked(target: &str) -> bool {
    let key = fixture_key(target);
    let entries = PARKED.entries();
    let entry = entries.iter().find(|entry| entry.key == key);
    entry.is_some_and(|entry| !entry.trial)
}

#[cfg(test)]
#[path = "parked_tests.rs"]
mod tests;
