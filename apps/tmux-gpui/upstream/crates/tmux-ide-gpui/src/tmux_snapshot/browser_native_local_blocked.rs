//! A machine ssh refuses (#935): it refused the sign-in, ssh can't confirm its
//! host key, or ssh gives changing answers for its name (#937). Trying again by itself can't help and may lock the user out, so
//! the machine is blocked: Home and an open session say what to do, and only a
//! person's Retry, refresh or connect tries it again. All but a host key
//! also get one try after each wake, network change and return to the app: the
//! person may have unlocked the key meanwhile, or be on another network.
use super::*;
use crate::tmux_snapshot::connection::network_watch;
use herdr_client::tmux_daemon::{SshRefusal, retry_parked_machines};

pub(super) use fleet::{AGENT_LOCKED, SIGN_IN, UNSETTLED};
pub(super) const HOST_KEY: &str = "SSH can't confirm this machine's host key. Connect once with ssh in Terminal to check the key, then retry.";
/// How soon a blocked window notices a wake or a return to the app.
const NOTICE: Duration = Duration::from_secs(2);

/// What the user reads when `error` blocks the machine; `None` when a later
/// try may work by itself.
pub(super) fn words(error: &herdr_client::tmux_daemon::Error) -> Option<&'static str> {
    Some(match error.ssh_refusal()? {
        SshRefusal::SignIn => SIGN_IN,
        SshRefusal::AgentLocked => AGENT_LOCKED,
        SshRefusal::HostKey => HOST_KEY,
        SshRefusal::Unsettled => UNSETTLED,
    })
}
/// Whether `words` say the sign-in was refused, or that ssh gives changing
/// answers: one try after a wake, a network change or a return to the app may
/// pass. A host key's never do.
pub(super) fn sign_in(words: &str) -> bool {
    [SIGN_IN, AGENT_LOCKED, UNSETTLED].contains(&words)
}
/// The last wake, network change or return this window acted on.
pub(super) struct SignIns(u64);
impl Default for SignIns {
    fn default() -> Self {
        Self(network_watch::sign_in_epoch())
    }
}
impl Local {
    /// A command a person gave to connect: the next discovery may start ssh
    /// again. Every other command leaves a blocked machine blocked. None of
    /// them takes a different machine than before.
    pub(super) fn person_connects(&self, command: &Command) {
        if matches!(
            command,
            Command::RetryReconnect { .. }
                | Command::Refresh { .. }
                | Command::UseMachine { .. }
                | Command::Machine { .. }
                | Command::MachineProfile { .. }
                | Command::FleetRetry { .. }
                | Command::FleetUseMachine { .. }
        ) {
            retry_parked_machines();
        }
    }
    /// "Use this machine" (#937): takes the machine the person read of, if it
    /// still is the one that was refused, and looks Home's machine up again.
    /// Yet another one that answers by then is refused with its own message.
    pub(super) fn use_machine(
        &mut self,
        request: u64,
        machine: &str,
        environment: &str,
    ) -> Result<(), Error> {
        if machine == self.machine_id
            && let Ok(source) = self.sources.observation_source()
        {
            source.accept_machine(environment);
        }
        self.home(request)
    }
    /// The Mac woke, its network changed or a person came back: whatever a
    /// refused sign-in stopped here gets one new try. The client lets ssh
    /// start once per machine (`retry_sign_ins_once`), whoever asks first; a
    /// second refusal stops it all again.
    pub(super) fn sign_in_tick(&mut self) -> Result<(), Error> {
        let epoch = network_watch::sign_in_epoch();
        if self.stage.is_some() || std::mem::replace(&mut self.sign_ins.0, epoch) == epoch {
            return Ok(());
        }
        self.background_fleet.retry_sign_ins();
        if let Some(recovery) = &self.recovery {
            if recovery.parked.is_some_and(sign_in) {
                return self.reconnect_unpark();
            }
        } else if self.sign_in_stopped_home() {
            self.quiet_now();
        } else if self.home.fault().is_some_and(sign_in) {
            return self.home_try_again();
        }
        Ok(())
    }
    fn sign_in_stopped_home(&self) -> bool {
        self.active.is_none()
            && self.state.surface == Surface::Home
            && self.state.home_phase == HomePhase::Unavailable
            && sign_in(&self.state.status)
    }
    /// How long the idle actor may park: nothing else wakes it for a try.
    pub(super) fn sign_in_wait(&self) -> Option<Duration> {
        let blocked = self.sign_in_stopped_home()
            || self.home.fault().is_some_and(sign_in)
            || self
                .recovery
                .as_ref()
                .is_some_and(|r| r.parked.is_some_and(sign_in))
            || self.background_fleet.sign_in_refused();
        blocked.then_some(NOTICE)
    }
}
