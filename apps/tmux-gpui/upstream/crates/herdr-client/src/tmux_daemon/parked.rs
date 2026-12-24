//! Machines that refused the SSH sign-in, or whose host key ssh can't confirm
//! (card #935). Trying again changes nothing until a person does something, and
//! a server may lock out an address that keeps failing. So such a machine is
//! parked: every later discovery of it, by any window or lane, gets the same
//! answer without starting ssh, until [`retry_parked_machines`].
use super::Error;
use crate::tmux_ssh::{DiscoveryError, Said, TransportError, TunnelError};
use std::sync::{Mutex, PoisonError};

/// Why ssh won't connect until a person does something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SshRefusal {
    /// The machine refused every sign-in method ssh tried.
    SignIn,
    /// ssh can't confirm the machine's host key, or it changed.
    HostKey,
}
impl SshRefusal {
    fn of(error: &TransportError) -> Option<(Self, &Said)> {
        match error.cause() {
            TransportError::Discovery(DiscoveryError::Authentication(said))
            | TransportError::Tunnel(TunnelError::Authentication(said)) => {
                Some((Self::SignIn, said))
            }
            TransportError::Discovery(DiscoveryError::HostKey(said))
            | TransportError::Tunnel(TunnelError::HostKey(said)) => Some((Self::HostKey, said)),
            _ => None,
        }
    }
}
impl Error {
    /// Set when ssh refused to connect in a way only a person can change:
    /// nothing may try the machine again by itself.
    pub fn ssh_refusal(&self) -> Option<SshRefusal> {
        match self {
            Self::Remote(error) => SshRefusal::of(error).map(|(refusal, _)| refusal),
            _ => None,
        }
    }
}

/// The refusals by SSH target.
pub(super) struct Parked(Mutex<Vec<(String, SshRefusal, Said)>>);
pub(super) static PARKED: Parked = Parked::new();
impl Parked {
    const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }
    /// The refusal `target` is parked on, as its discovery failed with it.
    pub(super) fn check(&self, target: &str) -> Result<(), TransportError> {
        let parked = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((_, refusal, said)) = parked.iter().find(|(known, ..)| known == target) else {
            return Ok(());
        };
        let said = said.clone();
        Err(TransportError::Discovery(match refusal {
            SshRefusal::SignIn => DiscoveryError::Authentication(said),
            SshRefusal::HostKey => DiscoveryError::HostKey(said),
        }))
    }
    /// Parks `target` when `error` is a refusal.
    pub(super) fn note(&self, target: &str, error: &TransportError) {
        let Some((refusal, said)) = SshRefusal::of(error) else {
            return;
        };
        let mut parked = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        parked.retain(|(known, ..)| known != target);
        parked.push((target.to_owned(), refusal, said.clone()));
    }
    fn clear(&self) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clear();
    }
}
/// A person asked to connect again: the next discovery of every parked
/// machine starts ssh. Never call it for a retry the app makes by itself.
pub fn retry_parked_machines() {
    PARKED.clear();
}

#[cfg(test)]
#[path = "parked_tests.rs"]
mod tests;
