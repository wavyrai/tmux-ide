//! Selected catalog observation has a separate read lane for Home or an open
//! agent picker. It never resets an interactive source or replays foreground work.
use super::*;
use herdr_client::tmux_daemon::{CatalogWatchWorker, FleetCatalog, PushedAgents};
#[derive(Default)]
pub(super) struct Gate {
    watch: Option<CatalogWatchWorker>,
    reader: Option<CatalogWorker>,
    last: Option<FleetCatalog>,
    dirty: bool,
    failure: Option<herdr_client::tmux_daemon::Error>,
    /// A push notification arrived since the agents last asked.
    notified: bool,
    /// The lane sequence `last` is known to reflect: the sequence when the
    /// last completed read started. A drop resumes the lane after it.
    cursor: Option<u64>,
    /// The lane sequence when the current read started.
    reading_from: Option<u64>,
    /// Dropped: the kept catalog waits for Home's retry (`release`).
    held: bool,
    /// Re-armed after a drop: report `Resumed` once the lane is settled.
    recovering: bool,
    /// When the kept catalog is read again because a server in it is away,
    /// and how often it was ([`Gate::recheck_due`]).
    recheck: Option<(Instant, u32)>,
    /// A list was kept without a lane, and no poll could open one since. The
    /// actor must not park before one does: nothing else may wake it, as in a
    /// window in the background (#1081).
    lane_due: bool,
    /// This Mac runs no tmux server ([`Gate::read_by_clock`]).
    by_clock: bool,
    /// Tests: a change the detached lane takes right after the next read is
    /// submitted, so a test sees which side of the submit the cursor was
    /// sampled on.
    #[cfg(test)]
    advance_after_submit: Option<u64>,
    /// Tests: how often a retry released the kept catalog. The lane it opens
    /// may fail at once and set `held` again before a test can look.
    #[cfg(test)]
    releases: u32,
}
/// A catalog with a registered server offline, or with no server online, is
/// read again by itself: first after 5 s, then doubling to once a minute. A
/// 2.9.22 daemon looks for an offline server only when it is asked, and says
/// nothing when one comes back, so Home showed "Create a local session to
/// begin" for a tmux server that was running again until someone refreshed
/// (soak, 12 Nov 2026).
const RECHECK_FIRST: Duration = Duration::from_secs(5);
const RECHECK_CAP: Duration = Duration::from_secs(60);
/// The same for another machine that runs no tmux server. When its last one
/// ended a while ago, its daemon does not say that a new one started (seen
/// with 2.9.33 and with #1085), so this read is what shows the session.
const RECHECK_EMPTY_CAP: Duration = Duration::from_secs(30);
/// The same without a tmux server on this Mac: nothing else tells Home of a
/// session started elsewhere, and a read is at most two loopback requests
/// (the server list before and after).
const CLOCK_FIRST: Duration = Duration::from_secs(1);
const CLOCK_CAP: Duration = Duration::from_secs(5);
fn online(server: &ServerRegistration) -> bool {
    matches!(server, ServerRegistration::Online { .. })
}
fn server_away(catalog: &FleetCatalog) -> bool {
    !catalog.servers.iter().all(online) || !catalog.servers.iter().any(online)
}
enum Notice {
    Changed(FleetCatalog),
    Failed(herdr_client::tmux_daemon::Error),
    /// The lane is back after a drop; the kept catalog stands until a change.
    Resumed,
}
impl Gate {
    pub(super) fn reset(&mut self) {
        *self = Self::default();
    }
    /// Whether the kept catalog is due to be read again for a server that
    /// is away. Each due read doubles the wait; a catalog with every server
    /// online, or none kept, ends it.
    fn recheck_due(&mut self, now: Instant) -> bool {
        let Some(last) = self.last.as_ref().filter(|last| server_away(last)) else {
            self.recheck = None;
            return false;
        };
        let (first, cap) = if self.by_clock {
            (CLOCK_FIRST, CLOCK_CAP)
        } else if !last.servers.iter().any(online) {
            (RECHECK_FIRST, RECHECK_EMPTY_CAP)
        } else {
            (RECHECK_FIRST, RECHECK_CAP)
        };
        let (due, reads) = *self.recheck.get_or_insert((now + first, 0));
        if now < due {
            return false;
        }
        let wait = first
            .saturating_mul(1u32.checked_shl(reads + 1).unwrap_or(u32::MAX))
            .min(cap);
        self.recheck = Some((now + wait, reads.saturating_add(1)));
        true
    }
    /// How long until the kept catalog is read again, for the actor's wait.
    fn recheck_wait(&self, now: Instant) -> Option<Duration> {
        let (due, _) = self.recheck?;
        Some(
            due.saturating_duration_since(now)
                .max(Duration::from_millis(50)),
        )
    }
    /// This Mac runs no tmux server. Its daemon then never acknowledges the
    /// events socket (2.9.33), so the lane would end after five seconds, again
    /// and again, and Home would say that it reconnects. The kept catalog is
    /// read again by itself instead ([`CLOCK_FIRST`]), until it has a server
    /// online. The first read is due from now on: the actor may park
    /// before it polls this lane again.
    fn read_by_clock(&mut self) {
        self.by_clock = true;
        self.lane_due = false;
        self.watch = None;
        self.failure = None;
        self.recovering = false;
        self.recheck
            .get_or_insert((Instant::now() + CLOCK_FIRST, 0));
    }
    fn cancel_read(&mut self) {
        if self.reader.take().is_some() {
            self.dirty = true;
            self.reading_from = None;
        }
    }
    /// A read starts. Only a live lane's sequence is a safe cursor for it: the
    /// read then reflects at least every change up to that sequence.
    fn read_started(&mut self, live_sequence: Option<u64>) {
        self.reading_from = live_sequence;
    }
    /// The read completed for the same daemon: its start becomes the cursor.
    /// A read without a live lane keeps the older cursor, which only replays
    /// more.
    fn read_completed(&mut self) {
        if let Some(sequence) = self.reading_from.take() {
            self.cursor = Some(sequence);
        }
    }
    /// A connection drop: end the lane and any read, keep the catalog and the
    /// cursor, and wait for Home's retry before connecting again.
    fn drop_link(&mut self) {
        self.cancel_read();
        self.watch.take();
        self.failure = None;
        self.held = true;
    }
    /// Home's retry is due. True when the kept catalog can be resumed rather
    /// than read again from scratch: one that has a lane. The hold ends either
    /// way: a lane that opens later, for a server that came online, has no
    /// other retry to wait for.
    fn release(&mut self) -> bool {
        if !std::mem::take(&mut self.held) || self.last.is_none() || self.by_clock {
            return false;
        }
        self.recovering = true;
        #[cfg(test)]
        {
            self.releases += 1;
        }
        true
    }
    fn seed(&mut self, snapshot: &FleetCatalog) {
        if self
            .last
            .as_ref()
            .is_some_and(|last| last.identity != snapshot.identity)
        {
            self.reset();
        }
        if snapshot.servers.iter().any(online) {
            self.by_clock = false;
        }
        self.last = Some(snapshot.clone());
        self.lane_due = self.watch.is_none() && !self.by_clock;
    }
    /// A read completed. The same daemon's catalog becomes the cursor's
    /// base; a different daemon fails the lane.
    fn on_read(
        &mut self,
        result: Result<CatalogResult, herdr_client::tmux_daemon::Error>,
    ) -> Result<Option<Notice>, Error> {
        match result {
            Ok(CatalogResult::FleetCatalog(snapshot)) => {
                if self
                    .last
                    .as_ref()
                    .is_none_or(|last| last.identity != snapshot.identity)
                {
                    return Ok(Some(Notice::Failed(
                        herdr_client::tmux_daemon::Error::IdentityChanged,
                    )));
                }
                self.read_completed();
                if self.last.as_ref() != Some(&snapshot) {
                    self.last = Some(snapshot.clone());
                    // What is away now starts its own count.
                    self.recheck = None;
                    return Ok(Some(Notice::Changed(snapshot)));
                }
                Ok(None)
            }
            Ok(_) => Err(Error::Invalid("unexpected selected catalog response")),
            Err(error) => Ok(Some(Notice::Failed(error))),
        }
    }
    /// Card #979: the lane pushed the catalog as read from `read_start`. It
    /// replaces the kept one with no read, and a read started no later than
    /// it is dropped: the push reflects at least what that read would.
    fn on_push(&mut self, read_start: u64, snapshot: FleetCatalog) -> Option<Notice> {
        if self
            .last
            .as_ref()
            .is_none_or(|last| last.identity != snapshot.identity)
        {
            return None;
        }
        if self
            .reading_from
            .is_none_or(|started| started <= read_start)
        {
            self.reader.take();
            self.reading_from = None;
            self.dirty = false;
        }
        self.cursor = Some(self.cursor.map_or(read_start, |c| c.max(read_start)));
        if self.last.as_ref() == Some(&snapshot) {
            return None;
        }
        self.last = Some(snapshot.clone());
        self.recheck = None;
        Some(Notice::Changed(snapshot))
    }
    fn poll(
        &mut self,
        source: &CatalogSource,
        visible: bool,
        eligible: bool,
    ) -> Result<Option<Notice>, Error> {
        if eligible || !visible {
            self.lane_due = false;
        }
        if !visible {
            self.cancel_read();
            self.watch.take();
            self.recheck = None;
            return Ok(None);
        }
        if !eligible {
            self.cancel_read();
        }
        if eligible
            && self.watch.is_none()
            && self.failure.is_none()
            && !self.held
            && !self.by_clock
            && let Some(last) = &self.last
        {
            let actor = std::thread::current();
            // After a drop, replay only what changed since the cursor.
            let after = self.cursor.filter(|_| self.recovering);
            self.watch = Some(CatalogWatchWorker::resume(
                source.clone(),
                last.identity.clone(),
                after,
                move || actor.unpark(),
            )?);
        }
        if let Some(notice) = self
            .watch
            .as_ref()
            .map(|watch| watch.poll())
            .transpose()?
            .flatten()
        {
            match notice {
                Ok(()) => {
                    self.dirty = true;
                    self.notified = true;
                }
                Err(error) => {
                    self.watch.take();
                    self.reader.take();
                    self.failure = Some(herdr_client::tmux_daemon::Error::CatalogWatch(Box::new(
                        error,
                    )));
                }
            }
        }
        if !eligible {
            return Ok(None);
        }
        if let Some(error) = self.failure.take() {
            return Ok(Some(Notice::Failed(error)));
        }
        if self.recovering && self.watch.as_ref().is_some_and(CatalogWatchWorker::settled) {
            self.recovering = false;
            return Ok(Some(Notice::Resumed));
        }
        if let Some((read_start, snapshot)) = self
            .watch
            .as_ref()
            .and_then(CatalogWatchWorker::take_catalog)
            && let Some(notice) = self.on_push(read_start, snapshot)
        {
            return Ok(Some(notice));
        }
        if let Some(result) = self
            .reader
            .as_mut()
            .map(|reader| reader.poll())
            .transpose()?
            .flatten()
        {
            self.reader.take();
            return self.on_read(result);
        }
        if self.reader.is_none() && self.recheck_due(Instant::now()) {
            self.dirty = true;
        }
        if self.dirty && self.reader.is_none() && self.last.is_some() {
            // Sampled before the read is submitted: the read then reflects at
            // least every change up to it. Only a live lane's sequence counts.
            self.read_started(self.watch.as_ref().and_then(CatalogWatchWorker::read_start));
            let mut reader = CatalogWorker::spawn_source(source.clone())?;
            reader.submit(CatalogAction::FleetCatalog)?;
            #[cfg(test)]
            if let (Some(sequence), Some(watch)) = (self.advance_after_submit.take(), &self.watch) {
                watch.advance_detached(sequence);
            }
            self.reader = Some(reader);
            self.dirty = false;
        }
        Ok(None)
    }
}
impl Owner {
    pub(in crate::tmux_snapshot) fn seed_catalog(
        &self,
        snapshot: &FleetCatalog,
    ) -> Result<(), Error> {
        let mut owned = self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?;
        if owned.stopped {
            return Err(Error::Invalid("native owner closed"));
        }
        owned.catalog.seed(snapshot);
        Ok(())
    }
    /// See [`Gate::read_by_clock`].
    pub(in crate::tmux_snapshot) fn read_catalog_by_clock(&self) -> Result<(), Error> {
        self.0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .read_by_clock();
        Ok(())
    }
    pub(in crate::tmux_snapshot) fn reset_catalog(&self) -> Result<(), Error> {
        self.0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .reset();
        Ok(())
    }
    pub(in crate::tmux_snapshot) fn drop_catalog_link(&self) -> Result<(), Error> {
        self.0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .drop_link();
        Ok(())
    }
    pub(in crate::tmux_snapshot) fn release_catalog(&self) -> Result<bool, Error> {
        Ok(self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .release())
    }
    pub(in crate::tmux_snapshot) fn cancel_catalog_read(&self) -> Result<(), Error> {
        self.0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .cancel_read();
        Ok(())
    }
    pub(in crate::tmux_snapshot) fn catalog_busy(&self) -> Result<bool, Error> {
        Ok(self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?
            .catalog
            .reader
            .is_some())
    }
    pub(in crate::tmux_snapshot) fn catalog_snapshot(&self) -> Result<Option<FleetCatalog>, Error> {
        let owned = self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?;
        Ok(if owned.stopped {
            None
        } else {
            owned.catalog.last.clone()
        })
    }
    /// Whether the selected catalog's daemon pushes fleet changes (registered
    /// servers, sessions, agents), and whether one arrived since the last call.
    pub(in crate::tmux_snapshot) fn catalog_push(&self) -> Result<(bool, bool), Error> {
        let mut owned = self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?;
        let catalog = &mut owned.catalog;
        let push = catalog
            .watch
            .as_ref()
            .is_some_and(CatalogWatchWorker::fleet_push);
        Ok((push, std::mem::take(&mut catalog.notified)))
    }
    /// The agent rows the selected lane pushed since the last call (card
    /// #979), with the catalog identity they belong to.
    pub(in crate::tmux_snapshot) fn catalog_agents(
        &self,
    ) -> Result<
        Option<(
            herdr_client::tmux_daemon::CatalogIdentity,
            Vec<PushedAgents>,
        )>,
        Error,
    > {
        let owned = self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?;
        let catalog = &owned.catalog;
        Ok(catalog
            .watch
            .as_ref()
            .zip(catalog.last.as_ref())
            .map(|(watch, last)| (last.identity.clone(), watch.take_agents()))
            .filter(|(_, agents)| !agents.is_empty()))
    }
    /// How long until the selected catalog reads itself again for a server
    /// that is away; `None` when nothing is.
    pub(in crate::tmux_snapshot) fn catalog_recheck_wait(&self) -> Option<Duration> {
        let owned = self.0.lock().ok()?;
        owned.catalog.recheck_wait(Instant::now())
    }
    fn lane_due(&self) -> bool {
        self.0
            .lock()
            .is_ok_and(|owned| !owned.stopped && owned.catalog.lane_due)
    }
    fn poll_catalog(&self, visible: bool, eligible: bool) -> Result<Option<Notice>, Error> {
        let mut owned = self
            .0
            .lock()
            .map_err(|_| Error::Invalid("native owner closed"))?;
        if owned.stopped {
            return Ok(None);
        }
        let source = owned.source.clone();
        owned.catalog.poll(&source, visible, eligible)
    }
}
/// Tests outside this module drive the selected lane through these.
#[cfg(test)]
#[allow(clippy::unwrap_used)]
impl Owner {
    /// Seeds `snapshot` and gives it `lane`, as a completed read would.
    pub(in crate::tmux_snapshot) fn install_test_lane(
        &self,
        snapshot: &FleetCatalog,
        lane: CatalogWatchWorker,
    ) {
        let mut owned = self.0.lock().unwrap();
        owned.catalog.seed(snapshot);
        owned.catalog.watch = Some(lane);
    }
    /// The lane ends with `error`, as a dropped socket would report it.
    pub(in crate::tmux_snapshot) fn fail_test_lane(&self, error: herdr_client::tmux_daemon::Error) {
        let mut owned = self.0.lock().unwrap();
        owned.catalog.watch.take();
        owned.catalog.failure = Some(error);
    }
    /// Whether the kept catalog waits for a retry after a drop.
    pub(in crate::tmux_snapshot) fn test_held(&self) -> bool {
        self.0.lock().unwrap().catalog.held
    }
    /// How often a retry released the kept catalog ([`Gate::release`]).
    pub(in crate::tmux_snapshot) fn test_releases(&self) -> u32 {
        self.0.lock().unwrap().catalog.releases
    }
}
impl Local {
    /// No wait at all while the next turn's tick can open the lane. During a
    /// step it cannot; the turn that ends the step asks again.
    pub(in crate::tmux_snapshot) fn catalog_lane_wait(&self) -> Option<Duration> {
        (self.stage.is_none() && self.sources.lane_due()).then_some(Duration::ZERO)
    }
    pub(in crate::tmux_snapshot) fn selected_catalog_tick(&mut self) -> Result<(), Error> {
        let home = self.state.surface == Surface::Home && self.state.home_phase == HomePhase::Live;
        // Card #876: the lane follows what the window shows, not whether it
        // is in front. One idle socket costs nothing; closing it each time the
        // window went to the background cost a reconnect and a full re-read
        // each time it came back. A step in flight (opening a session from
        // Home) keeps it too: reads wait for the step, the socket stays.
        let visible = home
            || self.workspace_catalog_observing()
            || self.picker_observing()
            || self.stage.is_some();
        let notice = self
            .sources
            .poll_catalog(visible, visible && self.stage.is_none())?;
        // With fleet push, agent rows refresh on the daemons' notices, not a
        // timer: this lane's, and each saved machine's (card #876).
        let (push, notified) = self.sources.catalog_push()?;
        let (pushing, fleet_notified) = self.background_fleet.agent_push(&self.machine_id, push)?;
        self.agents.pushed(&pushing, notified || fleet_notified);
        // Card #979: pushed agent rows replace one session's rows each, with
        // no read and no re-read of every session.
        if let Some((identity, agents)) = self.sources.catalog_agents()? {
            for agents in agents {
                self.agents.pushed_rows(&self.machine_id, &identity, agents);
            }
        }
        for (machine, identity, agents) in self.background_fleet.agent_changes()? {
            self.agents.pushed_rows(&machine, &identity, agents);
        }
        match notice {
            Some(Notice::Changed(snapshot)) if home => self.receive_catalog(snapshot, false),
            Some(Notice::Changed(snapshot)) => self.picker_catalog(&snapshot),
            Some(Notice::Failed(error)) if !home => self.workspace_catalog_lost(error),
            Some(Notice::Resumed) if home => self.home_resumed(),
            Some(Notice::Resumed) => self.workspace_catalog_resumed(),
            Some(Notice::Failed(error)) => self.home_catalog_failed(error),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
#[path = "browser_native_local_churn_live_tests.rs"]
mod churn_live_tests;
#[cfg(test)]
#[path = "browser_native_local_selected_catalog_push_tests.rs"]
mod push_tests;
#[cfg(test)]
#[path = "browser_native_local_quiet_link_tests.rs"]
mod quiet_link_tests;
#[cfg(test)]
#[path = "browser_native_local_selected_catalog_tests.rs"]
mod tests;
