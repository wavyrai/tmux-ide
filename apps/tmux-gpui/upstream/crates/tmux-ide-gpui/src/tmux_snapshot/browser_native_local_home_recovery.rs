//! Home reconnects by itself after its catalog connection drops: a daemon
//! restart or update, a stopped or frozen daemon, a closed events socket, a
//! failed session list. The last good list stays on screen with a quiet
//! "Reconnecting…" line, and each retry is a fresh discovery: the daemon record
//! is read again and its identity proved before any credentials are sent, so a
//! new daemon is accepted only through that proof, never from the old link.
//! Only a failure that cannot recover by itself stops with a reason.
use super::*;
use crate::tmux_snapshot::connection::network_watch;
use herdr_client::backoff;
use herdr_client::tmux_daemon::{CatalogEventError, CatalogWatchError, Error as DaemonError};

/// Backoff doubles from 250 ms to this cap, for as long as Home is in front.
/// A retry is a record read and one loopback request, so a short cap costs
/// little and brings Home back within seconds of a restarted daemon.
const MAX_DELAY: Duration = Duration::from_secs(5);
pub(super) const RECONNECTING: &str = "Reconnecting…";
pub(super) const STILL_RECONNECTING: &str = "Still reconnecting…";
// What the act-needed card says (#360), in plain words (onboarding A0).
pub(super) const CREDENTIALS: &str =
    "The background service refused this app's credentials. Quit and reopen Tmux IDE.";
pub(super) const DAEMON_UPDATE: &str =
    "The background service needs an update. Update Tmux IDE, then refresh.";
pub(super) const RECORD: &str = "Tmux IDE can't read the background service's details. Run tmux-ide doctor in Terminal, then refresh.";
pub(super) const PLATFORM: &str =
    "This Mac can't verify the background service. Refresh to try again.";
pub(super) const UNREADABLE: &str =
    "The background service sent something this app can't read. Refresh to try again.";
/// Protocol failures in a row before Home stops and says so.
const PROTOCOL_LIMIT: u8 = 3;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum HomeFailure {
    /// Retried with backoff for as long as Home is in front.
    Retry,
    /// Retried, but the same failure three times in a row stops.
    Protocol,
    /// Will not recover by itself: Home keeps its list and says why.
    Fatal(&'static str),
}
/// The link to the same daemon dropped: the socket failed or went quiet.
/// Anything about identity, the record or the protocol starts over instead.
fn same_daemon(error: &DaemonError) -> bool {
    match error {
        DaemonError::Network(_) => true,
        DaemonError::CatalogWatch(watch) => matches!(
            **watch,
            CatalogWatchError::Io(_)
                | CatalogWatchError::Socket(_)
                | CatalogWatchError::Closed
                | CatalogWatchError::Timeout
        ),
        _ => false,
    }
}
/// The act-needed state a publication carries (r3): a stopped Home's reason,
/// or a session window's recovery that gave up. Read from this module's own
/// constants, never from text a daemon sent.
pub(super) fn act(
    fault: Option<&'static str>,
    state: &State,
) -> Option<crate::tmux_snapshot::connection::Act> {
    use crate::tmux_snapshot::connection::Act;
    Some(match fault {
        Some(DAEMON_UPDATE) => Act::DaemonUpdate,
        Some(RECORD) => Act::Record,
        Some(CREDENTIALS) => Act::Credentials,
        Some(PLATFORM) => Act::Platform,
        Some(UNREADABLE) => Act::Unreadable,
        Some(blocked::SIGN_IN) => Act::SshSignIn,
        Some(blocked::AGENT_LOCKED) => Act::SshAgentLocked,
        Some(blocked::HOST_KEY) => Act::SshHostKey,
        Some(blocked::UNSETTLED) => Act::SshUnsettled,
        Some(reconnect::SSH_IDENTITY) => Act::SshIdentity,
        Some(_) => Act::Unreadable,
        // Also in an open session, which stays on screen while it is parked.
        None if state.status == blocked::SIGN_IN => Act::SshSignIn,
        None if state.status == blocked::AGENT_LOCKED => Act::SshAgentLocked,
        None if state.status == blocked::HOST_KEY => Act::SshHostKey,
        None if state.status == blocked::UNSETTLED => Act::SshUnsettled,
        None if ssh_failed(state) => Act::SshFailed,
        None if state.home_phase != HomePhase::Unavailable => return None,
        None if state.status == reconnect::GAVE_UP => Act::GaveUp,
        None if state.status == reconnect::UPDATE_APP => Act::AppUpdate,
        None if state.status == reconnect::SSH_IDENTITY => Act::SshIdentity,
        None => return None,
    })
}
/// Tries a live Home makes before it says why its machine can't be reached:
/// about four seconds of waits, besides what each try takes.
const TRIES_BEFORE_REASON: u32 = 4;
/// Home has a reason to show for the machine it could not reach (#936).
fn ssh_failed(state: &State) -> bool {
    let Some(failure) = state
        .ssh_failure
        .as_ref()
        .filter(|_| state.surface == Surface::Home)
    else {
        return false;
    };
    match state.home_phase {
        HomePhase::Unavailable => state.status == failure.words,
        HomePhase::Live => state
            .reconnect_attempt
            .is_some_and(|tries| tries >= TRIES_BEFORE_REASON),
        HomePhase::Loading => false,
    }
}
pub(super) fn classify(error: &DaemonError) -> HomeFailure {
    use HomeFailure::{Fatal, Protocol, Retry};
    if let Some(words) = blocked::words(error) {
        return Fatal(words);
    }
    if quiet::another_machine(error) {
        return Fatal(reconnect::SSH_IDENTITY);
    }
    match error {
        DaemonError::Incompatible(_) => Fatal(DAEMON_UPDATE),
        DaemonError::RecordFormat | DaemonError::RecordSecurity | DaemonError::Endpoint => {
            Fatal(RECORD)
        }
        DaemonError::RequestStatus(401 | 403) => Fatal(CREDENTIALS),
        DaemonError::UnsupportedPlatform => Fatal(PLATFORM),
        DaemonError::IdentityFormat
        | DaemonError::ResourceFormat
        | DaemonError::Control(_)
        | DaemonError::Capability(_) => Protocol,
        DaemonError::CatalogWatch(watch) => match watch.as_ref() {
            CatalogWatchError::Owner(owner) => classify(owner),
            // The events socket's upgrade was refused for its credentials.
            refused if refused.refused_credentials() => Fatal(CREDENTIALS),
            // A bad frame, identity or retired lane: a fresh read decides.
            CatalogWatchError::Protocol(
                CatalogEventError::Frame | CatalogEventError::Identity | CatalogEventError::Retired,
            ) => Protocol,
            // Socket I/O, a reset, any close (including the daemon's 1013
            // "reconnect and reseed"), a deadline, an unavailable lane.
            _ => Retry,
        },
        // A restart, an update, a gone process, a moved record, a busy
        // daemon, a failed session list, a lost tunnel: all read-only to retry.
        _ => Retry,
    }
}

#[derive(Default)]
pub(super) struct Recovery {
    /// `Some` while Home is reconnecting.
    active: Option<Attempt>,
    /// Set when Home stopped on a failure that won't recover by itself.
    fault: Option<&'static str>,
    /// A Home that failed to load keeps looking for its daemon.
    pub(super) quiet: quiet::Quiet,
    /// The last failure was the daemon's own answer: it runs.
    refused: bool,
}
struct Attempt {
    attempts: u32,
    due: Option<Instant>,
    protocol: u8,
    /// The wake and network epoch when it failed: when it moves on, the retry
    /// is due at once and the backoff starts over, as a session stream's
    /// recovery does (card #876, from #863).
    network: u64,
}
impl Recovery {
    pub(super) fn active(&self) -> bool {
        self.active.is_some()
    }
    /// Shown as the attempt count beside "Reconnecting…".
    pub(super) fn attempt(&self) -> Option<u32> {
        self.active.as_ref().map(|a| a.attempts.max(1))
    }
    /// "Reconnecting…", then "Reconnecting… attempt N" once a retry has failed.
    fn status(&self) -> String {
        match self.active.as_ref().map(|a| a.attempts) {
            Some(tried) if tried > 0 => format!("{RECONNECTING} attempt {}", tried + 1),
            _ => RECONNECTING.into(),
        }
    }
    pub(super) fn wait(&self, now: Instant) -> Option<Duration> {
        self.active
            .as_ref()
            .and_then(|a| a.due)
            .map(|due| due.saturating_duration_since(now))
    }
    pub(super) fn fault(&self) -> Option<&'static str> {
        self.fault
    }
    /// Notes how a load failed; true when that changed whether the daemon
    /// had answered.
    pub(super) fn note_answer(&mut self, error: &DaemonError) -> bool {
        let refused = matches!(
            error,
            DaemonError::RequestStatus(_) | DaemonError::ResourceFormat
        );
        std::mem::replace(&mut self.refused, refused) != refused
    }
    pub(super) fn refused(&self) -> bool {
        self.refused
    }
    pub(super) fn retry_now(&mut self, now: Instant) {
        if let Some(attempt) = self.active.as_mut()
            && attempt.due.is_some()
        {
            attempt.due = Some(now);
        }
    }
    /// Records a failure; `Err` carries the message of one that stops Home.
    fn failed(&mut self, failure: HomeFailure, now: Instant) -> Result<(), &'static str> {
        let attempt = self.active.get_or_insert(Attempt {
            attempts: 0,
            due: None,
            protocol: 0,
            network: network_watch::epoch(),
        });
        match failure {
            HomeFailure::Fatal(message) => return Err(message),
            HomeFailure::Protocol => {
                attempt.protocol += 1;
                if attempt.protocol >= PROTOCOL_LIMIT {
                    return Err(UNREADABLE);
                }
            }
            HomeFailure::Retry => attempt.protocol = 0,
        }
        let ceiling = backoff::ceiling(Duration::from_millis(250), attempt.attempts, MAX_DELAY);
        attempt.due = Some(now + backoff::spread(ceiling));
        Ok(())
    }
    /// Takes the attempt that is due, if any.
    fn due(&mut self, now: Instant) -> bool {
        let Some(attempt) = self.active.as_mut() else {
            return false;
        };
        let network = network_watch::epoch();
        if attempt.due.is_some() && network != attempt.network {
            // The Mac woke or the network is back: try now, from the start.
            attempt.network = network;
            attempt.attempts = 0;
            attempt.due = Some(now);
        }
        if attempt.due.is_none_or(|due| now < due) {
            return false;
        }
        attempt.due = None;
        attempt.attempts = attempt.attempts.saturating_add(1);
        true
    }
}

impl Local {
    /// Home is the window's surface, in front or not: a window that is not
    /// the key window recovers its list too, as a session stream does
    /// (owner, 12 Nov: decision 1; review N4).
    fn home_visible(&self) -> bool {
        self.state.surface == Surface::Home && self.state.home_phase == HomePhase::Live
    }
    /// Home's catalog failed: keep the list, drop the dead link, and retry.
    pub(super) fn home_catalog_failed(&mut self, error: DaemonError) -> Result<(), Error> {
        // Bounded messages only: codes and numbers, no payloads.
        eprintln!("tmux-ide: Home catalog failed: {error}");
        self.note_ssh_failure(&error);
        match self.home.failed(classify(&error), Instant::now()) {
            Ok(()) => {
                // The same daemon keeps its catalog and cursor for a resume;
                // anything else is a fresh discovery with nothing kept.
                if same_daemon(&error) {
                    self.sources.drop_catalog_link()?;
                } else {
                    self.sources.reset_catalog()?;
                }
                self.worker.reset();
                self.home.fault = None;
                self.state.status = self.home.status();
            }
            Err(message) => {
                self.sources.reset_catalog()?;
                self.home = Recovery {
                    active: None,
                    fault: Some(message),
                    ..Recovery::default()
                };
                self.state.status = message.into();
            }
        }
        self.publish()
    }
    /// How long the idle actor may park before Home's or an open session's
    /// next retry. None elsewhere: nothing runs there, so a due retry must not
    /// keep the actor awake.
    pub(super) fn home_recovery_wait(&self) -> Option<Duration> {
        let now = Instant::now();
        let quiet = self.home.quiet.wait(now);
        let home = self.home_visible().then(|| self.home.wait(now));
        let session = self
            .workspace_catalog_observing()
            .then(|| self.agents.lane.wait(now));
        home.flatten()
            .into_iter()
            .chain(session.flatten())
            .chain(quiet)
            .chain(self.local_question_wait())
            .min()
    }
    /// One new load of a live Home that had stopped on a fault.
    pub(super) fn home_try_again(&mut self) -> Result<(), Error> {
        self.home.fault = None;
        self.home.active = Some(Attempt {
            attempts: 0,
            due: Some(Instant::now()),
            protocol: 0,
            network: network_watch::epoch(),
        });
        self.state.status = self.home.status();
        self.publish()
    }
    pub(super) fn home_recovery_tick(&mut self) -> Result<(), Error> {
        self.session_lane_tick()?;
        self.local_question_tick();
        if self.stage.is_some() || !self.home_visible() || !self.home.due(Instant::now()) {
            return Ok(());
        }
        if self.sources.release_catalog()? {
            // Resume the kept catalog's lane; a full read only if it changed.
            self.submitted = false;
            self.state.status = self.home.status();
            self.publish()?;
            return self.open_released_lane();
        }
        self.stage = Some(Stage::Servers);
        self.submitted = false;
        self.state.status = self.home.status();
        self.publish()
    }
    /// The kept catalog's lane is back: Home is current again without a read.
    pub(super) fn home_resumed(&mut self) -> Result<(), Error> {
        if self.home.active.is_none() {
            return Ok(());
        }
        self.home_recovered();
        self.state.status = self.listed_status().into();
        self.publish()
    }
    /// The open session's catalog lane dropped (card #876). A dropped link to
    /// the same daemon is retried with Home's backoff, and at once on wake or
    /// a network change, by the session's own recovery (`agents.lane`, never
    /// Home's, so opening another session is not refused meanwhile). The
    /// agent rows stay as last known (`agent_tick` pauses them while it is
    /// active). Anything else stops observing until the session is opened
    /// again, as before.
    pub(super) fn workspace_catalog_lost(&mut self, error: DaemonError) -> Result<(), Error> {
        if !same_daemon(&error) || classify(&error) != HomeFailure::Retry {
            self.agents.lane = Recovery::default();
            return self.workspace_catalog_failed();
        }
        eprintln!("tmux-ide: session catalog link lost: {error}");
        if self
            .agents
            .lane
            .failed(HomeFailure::Retry, Instant::now())
            .is_err()
        {
            self.agents.lane = Recovery::default();
            return self.workspace_catalog_failed();
        }
        self.sources.drop_catalog_link()?;
        self.agent_tick()
    }
    /// The session's lane is back on the same daemon: the rows are read once
    /// again in place.
    pub(super) fn workspace_catalog_resumed(&mut self) -> Result<(), Error> {
        self.agents.lane = Recovery::default();
        self.agent_tick()
    }
    /// The open session's lane retry. A session's status line is the
    /// terminal's, so nothing is said here. When the session is no longer
    /// observed (Home, another session opening), its retry ends and the kept
    /// catalog's lane is resumed for whatever observes it next, so nothing
    /// is left waiting for a retry that no longer runs.
    fn session_lane_tick(&mut self) -> Result<(), Error> {
        if !self.agents.lane.active() {
            return Ok(());
        }
        if !self.workspace_catalog_observing() {
            self.agents.lane = Recovery::default();
            self.sources.release_catalog()?;
            return Ok(());
        }
        if self.stage.is_some() || !self.agents.lane.due(Instant::now()) {
            return Ok(());
        }
        if !self.sources.release_catalog()? {
            self.agents.lane = Recovery::default();
            return self.workspace_catalog_failed();
        }
        self.open_released_lane()
    }
    /// A retry released the kept lane: open it in this turn, while no step is
    /// in flight. The retry has taken its timer, so only the lane's worker
    /// wakes the actor now. Left to a later turn's poll, the lane may never
    /// open: a step (a registry read after a daemon restart) is in flight at
    /// each poll, ends after it, and the actor parks with nothing to wake it
    /// (card #888).
    fn open_released_lane(&mut self) -> Result<(), Error> {
        self.selected_catalog_tick()
    }
    /// A fresh catalog arrived. The kept list stays: the catalog replaces it
    /// row by row, and keeps row ids only for the same daemon identity
    /// (`receive_catalog`), so Home doesn't repaint after a drop.
    pub(super) fn home_recovered(&mut self) {
        self.quiet_found();
        self.home = Recovery::default();
        self.state.ssh_failure = None;
        self.state.other_machine = None;
    }
    /// Opening a session waits for Home to reconnect, and is refused with the
    /// reason after a failure that won't recover by itself.
    pub(super) fn home_open_blocked(&mut self) -> Result<bool, Error> {
        let status = match (self.home.active(), self.home.fault) {
            (true, _) => STILL_RECONNECTING,
            (false, Some(reason)) => reason,
            (false, None) => return Ok(false),
        };
        self.state.status = status.into();
        self.publish()?;
        Ok(true)
    }
}

#[cfg(test)]
#[path = "browser_native_local_home_recovery_restart_tests.rs"]
mod restart_tests;
#[cfg(test)]
#[path = "browser_native_local_home_recovery_tests.rs"]
mod tests;
