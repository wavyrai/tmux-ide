//! A machine ssh refuses (#935): it refused the sign-in, or ssh can't confirm
//! its host key. Trying again by itself can't help and may lock the user out, so
//! the machine is blocked: Home and an open session say what to do, and only a
//! person's Retry, refresh or connect tries it again.
use super::*;
use herdr_client::tmux_daemon::{SshRefusal, retry_parked_machines};

pub(super) const SIGN_IN: &str = "This machine refused the SSH sign-in. Check that you can sign in with ssh in Terminal, then retry.";
pub(super) const HOST_KEY: &str = "SSH can't confirm this machine's host key. Connect once with ssh in Terminal to check the key, then retry.";

/// What the user reads when `error` blocks the machine; `None` when a later
/// try may work by itself.
pub(super) fn words(error: &herdr_client::tmux_daemon::Error) -> Option<&'static str> {
    Some(match error.ssh_refusal()? {
        SshRefusal::SignIn => SIGN_IN,
        SshRefusal::HostKey => HOST_KEY,
    })
}
impl Local {
    /// A command a person gave to connect: the next discovery may start ssh
    /// again, and may take the different machine Home told them of. Every other
    /// command leaves a blocked machine blocked. (The sidebar's Retry takes its
    /// own machine in `fleet_apply_control`.)
    pub(super) fn person_connects(&self, command: &Command) {
        let again = matches!(
            command,
            Command::RetryReconnect { .. } | Command::Refresh { .. }
        );
        if again {
            if let Ok(source) = self.sources.observation_source() {
                source.accept_machine();
            }
        }
        if again
            || matches!(
                command,
                Command::Machine { .. }
                    | Command::MachineProfile { .. }
                    | Command::FleetRetry { .. }
            )
        {
            retry_parked_machines();
        }
    }
}
