//! Allowlisted owner diagnostics. Catalog availability and action tokens stay authoritative.
use super::{Group, Phase};
use serde::{Deserialize, Serialize};

/// The machine refused every way ssh tried to sign in.
pub(in crate::tmux_snapshot) const SIGN_IN: &str = "This machine refused the SSH sign-in. Tmux IDE needs a key or an SSH agent and can't enter a password. Check that ssh in Terminal signs in without one, then retry.";
/// This Mac's ssh agent would not use its key.
pub(in crate::tmux_snapshot) const AGENT_LOCKED: &str =
    "Your SSH agent, or the key in it, is locked, so ssh couldn't sign in. Unlock it, then retry.";
/// ssh's config leads somewhere else each time (#937).
pub(in crate::tmux_snapshot) const UNSETTLED: &str = "SSH gives changing answers for this name, so Tmux IDE can't tell which machine it means. Check its Match rules in ~/.ssh/config, then retry.";

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(in crate::tmux_snapshot) struct Diagnostic {
    phase: ConnectionPhase,
    failure: Option<Failure>,
    /// ssh's last lines and the end of the machine's log, redacted; only for
    /// the failures this process saw itself.
    #[serde(skip)]
    details: Option<String>,
    /// The different machine that answered, which a person may choose (#937).
    #[serde(skip)]
    other: Option<String>,
}
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum ConnectionPhase {
    Connecting,
    Ready,
    Reconnecting,
    NeedsAttention,
    Disconnected,
}
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Failure {
    Unavailable,
    IdentityMismatch,
    /// Not the machine that answered here before.
    OtherMachine,
    /// Nor does it say which one it is.
    UnprovenMachine,
    /// ssh's config leads somewhere else each time.
    UnsettledName,
    InvalidTarget,
    InvalidDescriptor,
    Incompatible,
    SshAuthentication,
    SshAgentLocked,
    SshHostKey,
    RemoteCliMissing,
    DaemonMissing,
    /// ssh is in, but tmux-ide there gave no answer.
    NotAnswering,
    /// ssh ended by itself, before or after the forward was ready.
    SshEnded,
    /// ssh gave no answer in time.
    SshSlow,
}
impl Failure {
    /// What happened and what to do, in plain words.
    const fn words(self) -> &'static str {
        match self {
            Self::Unavailable => "Cannot reach this machine. Check its connection and SSH access.",
            Self::IdentityMismatch => {
                "This SSH route reached a different machine. Review its settings."
            }
            Self::OtherMachine => {
                "SSH now leads to a different machine than before. It may be a different computer. Check it before you use it."
            }
            Self::UnprovenMachine => {
                "SSH may lead to a different machine now: the one that answers doesn't say which it is. Update Tmux IDE there, then retry."
            }
            Self::UnsettledName => UNSETTLED,
            Self::InvalidTarget => "Check the SSH alias in this machine’s settings.",
            Self::InvalidDescriptor => {
                "This app can't read the answer of Tmux IDE on this machine. Update both, then retry."
            }
            Self::Incompatible => {
                "Tmux IDE on this machine and this app don't fit together. Update both, then retry."
            }
            Self::SshAuthentication => SIGN_IN,
            Self::SshAgentLocked => AGENT_LOCKED,
            Self::SshHostKey => {
                "SSH host verification failed. Verify the host in your terminal, then retry."
            }
            Self::RemoteCliMissing => {
                "tmux-ide was not found on this machine. Install it there or check its SSH PATH, then retry."
            }
            Self::DaemonMissing => {
                "Tmux IDE isn't running on this machine. Start it there, then retry."
            }
            Self::NotAnswering => {
                "SSH connected, but Tmux IDE on this machine didn't answer. Check that it runs there, then retry."
            }
            Self::SshEnded => {
                "SSH ended before the connection was ready. Check that ssh works in Terminal, then retry."
            }
            Self::SshSlow => {
                "This machine didn't answer over SSH in time. Check its connection, then retry."
            }
        }
    }
    /// Why the connection to a machine failed; `None` when it was not SSH, or
    /// the app ended it.
    #[cfg(unix)]
    fn of(error: &herdr_client::tmux_daemon::Error) -> Option<Self> {
        use herdr_client::tmux_daemon::{CatalogWatchError, Error as DaemonError};
        use herdr_client::tmux_ssh::{
            DiscoveryError as Discovery, Error, RemoteFailure, TransportError as Transport,
            TunnelError as Tunnel,
        };
        let remote = match error {
            DaemonError::Remote(remote) => remote.cause(),
            DaemonError::CatalogWatch(watch) => match watch.as_ref() {
                CatalogWatchError::Owner(owner) => return Self::of(owner),
                _ => return None,
            },
            _ => return None,
        };
        Some(match remote {
            Transport::Discovery(Discovery::Authentication(said))
            | Transport::Tunnel(Tunnel::Authentication(said)) => {
                if said.agent_refused() {
                    Self::SshAgentLocked
                } else {
                    Self::SshAuthentication
                }
            }
            Transport::Discovery(Discovery::HostKey(_)) | Transport::Tunnel(Tunnel::HostKey(_)) => {
                Self::SshHostKey
            }
            Transport::Discovery(Discovery::Unreachable(_)) => Self::Unavailable,
            Transport::Discovery(Discovery::MissingCli) => Self::RemoteCliMissing,
            Transport::Discovery(Discovery::Timeout) => Self::SshSlow,
            Transport::Discovery(Discovery::OtherMachine(Some(_))) => Self::OtherMachine,
            Transport::Discovery(Discovery::OtherMachine(None)) => Self::UnprovenMachine,
            Transport::Discovery(Discovery::Unsettled) => Self::UnsettledName,
            Transport::Discovery(Discovery::OutputLimit) => Self::InvalidDescriptor,
            Transport::Discovery(Discovery::Descriptor(error)) => match error {
                Error::Descriptor => Self::InvalidDescriptor,
                Error::Incompatible(_) | Error::Remote(RemoteFailure::Incompatible) => {
                    Self::Incompatible
                }
                Error::Remote(RemoteFailure::DaemonMissing) => Self::DaemonMissing,
                Error::Remote(RemoteFailure::Unavailable) => Self::NotAnswering,
                Error::Environment => Self::IdentityMismatch,
                Error::Target | Error::Port => Self::InvalidTarget,
            },
            Transport::Discovery(Discovery::Exit(_) | Discovery::Io(_))
            | Transport::Tunnel(Tunnel::Exited(_) | Tunnel::Io(_) | Tunnel::Worker) => {
                Self::SshEnded
            }
            Transport::Connection(_) | Transport::Timeout => Self::NotAnswering,
            Transport::Discovery(Discovery::Cancelled)
            | Transport::Tunnel(Tunnel::Retired | Tunnel::ShutdownTimeout)
            | Transport::Cancelled
            | Transport::Explained { .. } => return None,
        })
    }
    #[cfg(not(unix))]
    fn of(_: &herdr_client::tmux_daemon::Error) -> Option<Self> {
        None
    }
}
impl Diagnostic {
    /// Why reaching a machine failed; `None` when it was not SSH.
    pub(in crate::tmux_snapshot) fn of(error: &herdr_client::tmux_daemon::Error) -> Option<Self> {
        Some(Self {
            phase: ConnectionPhase::NeedsAttention,
            failure: Some(Failure::of(error)?),
            details: error.ssh_notice(),
            other: error.other_machine().map(str::to_owned),
        })
    }
    /// What one try after a wake may pass (`blocked::sign_in`): a refused
    /// sign-in, or changing answers of ssh.
    pub(in crate::tmux_snapshot) fn sign_in(&self) -> bool {
        matches!(
            self.failure,
            Some(Failure::SshAuthentication | Failure::SshAgentLocked | Failure::UnsettledName)
        )
    }
    pub(in crate::tmux_snapshot) fn words(&self) -> Option<&'static str> {
        self.failure.map(Failure::words)
    }
    pub(in crate::tmux_snapshot) fn other_machine(&self) -> Option<&str> {
        self.other.as_deref()
    }
    pub(in crate::tmux_snapshot) fn details(&self) -> Option<&str> {
        self.details.as_deref()
    }
}
impl Group {
    /// Whether only the user can bring this machine back (r3): SSH credentials,
    /// host keys, a missing CLI or daemon, a daemon to update, another machine
    /// behind the route. Never retried by itself.
    pub(in crate::tmux_snapshot) fn needs_user(&self) -> bool {
        self.conflict
            || (self.state != Phase::Ready
                && self.diagnostic.as_ref().is_some_and(|d| {
                    matches!(
                        d.failure,
                        Some(
                            Failure::IdentityMismatch
                                | Failure::OtherMachine
                                | Failure::UnprovenMachine
                                | Failure::UnsettledName
                                | Failure::InvalidTarget
                                | Failure::Incompatible
                                | Failure::SshAuthentication
                                | Failure::SshAgentLocked
                                | Failure::SshHostKey
                                | Failure::RemoteCliMissing
                                | Failure::DaemonMissing
                        )
                    )
                }))
    }
    /// The remote daemon speaks a protocol this app does not.
    pub(in crate::tmux_snapshot) fn needs_update(&self) -> bool {
        self.diagnostic
            .as_ref()
            .is_some_and(|d| matches!(d.failure, Some(Failure::Incompatible)))
    }
    pub(in crate::tmux_snapshot) fn connection_hint(&self) -> Option<&'static str> {
        if self.conflict {
            return Some(
                "Machine identity changed. Review the machine settings before reconnecting.",
            );
        }
        if self.state == Phase::Ready {
            return None;
        }
        let diagnostic = self.diagnostic.as_ref()?;
        if diagnostic.phase == ConnectionPhase::Ready {
            // A ready transport does not imply an available catalog.
            return None;
        }
        diagnostic.words().or_else(|| {
            (diagnostic.phase == ConnectionPhase::Reconnecting)
                .then_some("Reconnecting to this machine…")
        })
    }
}

#[cfg(test)]
#[path = "diagnostic/tests.rs"]
mod tests;
