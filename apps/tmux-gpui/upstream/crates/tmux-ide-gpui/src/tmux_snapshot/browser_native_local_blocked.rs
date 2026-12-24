//! A machine ssh refuses (#935): it refused the sign-in, or ssh can't confirm
//! its host key. Trying again by itself can't help and may lock the user out, so
//! the machine is blocked: Home and an open session say what to do, and only a
//! person's Retry, refresh or connect tries it again.
use super::Command;
use herdr_client::tmux_daemon::{Error, SshRefusal, retry_parked_machines};

pub(super) const SIGN_IN: &str = "This machine refused the SSH sign-in. Check that you can sign in with ssh in Terminal, then retry.";
pub(super) const HOST_KEY: &str = "SSH can't confirm this machine's host key. Connect once with ssh in Terminal to check the key, then retry.";

/// What the user reads when `error` blocks the machine; `None` when a later
/// try may work by itself.
pub(super) fn words(error: &Error) -> Option<&'static str> {
    Some(match error.ssh_refusal()? {
        SshRefusal::SignIn => SIGN_IN,
        SshRefusal::HostKey => HOST_KEY,
    })
}
/// Lets the next discovery start ssh again, for a command a person gave to
/// connect. Every other command leaves a blocked machine blocked.
pub(super) fn unpark(command: &Command) {
    if matches!(
        command,
        Command::RetryReconnect { .. }
            | Command::Refresh { .. }
            | Command::Machine { .. }
            | Command::MachineProfile { .. }
            | Command::FleetRetry { .. }
    ) {
        retry_parked_machines();
    }
}
