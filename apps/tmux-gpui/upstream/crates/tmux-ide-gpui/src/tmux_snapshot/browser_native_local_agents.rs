//! Bounded fleet agent observation. One pool survives navigation and retains
//! canceled workers until retirement; terminal input never uses this lane.
use super::*;
use herdr_client::tmux_daemon::{
    AgentObservation, AgentObservationPool, AgentObservationRequest, AgentSelection,
    CatalogIdentity, FleetCatalog, MAX_AGENT_OBSERVATION_SESSIONS, ObservedAgent,
    plain_session_name,
};
#[path = "browser_native_local_agent_picker.rs"]
mod picker;
#[path = "browser_native_local_agent_projection.rs"]
mod projection;
#[path = "browser_native_local_agents_push.rs"]
mod push;
#[path = "browser_native_local_agent_recovery.rs"]
mod recovery;
#[path = "browser_native_local_agent_slots.rs"]
mod slots;
#[path = "browser_native_local_workspace_agents.rs"]
mod workspace_fleet;
#[derive(Clone, PartialEq, Eq)]
struct Context {
    machine: String,
    machine_label: String,
    incarnation: Option<uuid::Uuid>,
    readable: bool,
    key: String,
    catalog_identity: CatalogIdentity,
    scope: ServerScope,
    live: String,
    workspace: Option<String>,
    session_label: String,
    server_label: Option<String>,
    /// The machine is away and being retried (card #885): its last-known rows
    /// stay, not clickable, until it answers again.
    reconnecting: bool,
}
enum Observed {
    Loading,
    Failed,
    Ready(AgentObservation),
}
pub(super) enum TabObservation<'a> {
    Pending,
    Unavailable,
    Ready(uuid::Uuid, &'a AgentObservation),
}
struct Slot {
    context: Context,
    observed: Observed,
    /// The observation batch `observed` came from. Its rows keep their keys
    /// until a different observation replaces it (card #716).
    epoch: Option<uuid::Uuid>,
    /// Kept from before a change of route (card #885): shown, but not
    /// clickable, until this session is read again.
    last_known: bool,
}
#[derive(Default)]
pub(super) struct Gate {
    pool: AgentObservationPool,
    picker: picker::Picker,
    workspace_scope: Option<(u64, u64)>,
    next_workspace_scope: u64,
    workspace_attempt: u64,
    workspace_seeded: bool,
    catalog_unavailable: bool,
    machine_filter: Option<String>,
    extra_sessions: usize,
    control_first: Option<u64>,
    retry_first: Option<u64>,
    load_first: Option<u64>,
    catalog: Vec<Context>,
    catalog_total: usize,
    sources: BTreeMap<String, CatalogSource>,
    incomplete_routes: usize,
    contexts: Vec<Context>,
    slots: Vec<Slot>,
    epoch: Option<uuid::Uuid>,
    /// Paused across a connection drop: the shown rows are last known and are
    /// re-read once the link is back (`Self::pause`).
    stale: bool,
    /// The re-read after a drop is running: rows are still last known.
    rereading: bool,
    /// The next read covers only the sessions that need it (card #885).
    partial: bool,
    /// A read was cut short by navigation: the next one covers every session.
    reread_all: bool,
    revision: u64,
    published: BTreeMap<String, u64>,
    total: usize,
    workspace: bool,
    enabled: bool,
    cycle: bool,
    due: Option<Instant>,
    /// Card #1009: the due read may not run now (the window is in the
    /// background without push, or a stage runs). It is then no wake-up time:
    /// coming to the front and a daemon's notice each unpark the actor.
    held: bool,
    /// Every observed session is on a daemon that pushes agent changes, so no
    /// periodic re-read is scheduled after a cycle.
    pushed: bool,
    /// Card #979: sessions whose rows a daemon pushed during the running
    /// batch. That batch's older reads of them are dropped.
    pushed_keys: std::collections::BTreeSet<String>,
    /// Sessions a daemon could not push rows for: each is read on its own.
    reread: std::collections::BTreeSet<String>,
    /// A pushed row changed what is shown: publish it.
    push_changed: bool,
    /// The workspace status line before a click was refused, put back by the
    /// next agent that opens.
    refused_status: Option<String>,
    /// The open session's catalog lane is being retried (card #876). Its own
    /// recovery, apart from Home's: it never blocks opening a session and
    /// never speaks on the status line.
    pub(super) lane: home_recovery::Recovery,
}
impl Gate {
    pub(super) fn tab_observation(
        &self,
        machine: &str,
        identity: &CatalogIdentity,
        scope: &ServerScope,
        live: &str,
    ) -> TabObservation<'_> {
        match self.slots.iter().find(|s| {
            s.context.machine == machine
                && &s.context.catalog_identity == identity
                && &s.context.scope == scope
                && s.context.live == live
        }) {
            // Kept from before a change of route: the tab waits for the re-read.
            Some(s) if s.last_known => TabObservation::Pending,
            Some(s) => match &s.observed {
                Observed::Loading => TabObservation::Pending,
                Observed::Ready(value) => self.epoch.map_or(TabObservation::Unavailable, |epoch| {
                    TabObservation::Ready(epoch, value)
                }),
                Observed::Failed => TabObservation::Unavailable,
            },
            None => TabObservation::Unavailable,
        }
    }
    /// A connection drop: stop reading, keep every shown row as last known.
    /// Cancelled reads never deliver (`AgentObservationPool::cancel`), so no
    /// row turns into a failure because the link was down.
    pub(super) fn pause(&mut self) {
        if self.enabled {
            self.pool.cancel();
            self.cycle = false;
            self.due = None;
            self.stale = true;
        }
    }
    /// The shown rows are last known, not current.
    pub(super) fn last_known(&self) -> bool {
        self.stale || self.rereading
    }
    pub(super) fn cancel(&mut self) {
        self.stale = false;
        self.rereading = false;
        self.partial = false;
        self.reread_all = false;
        self.reread.clear();
        self.pushed_keys.clear();
        self.pool.cancel();
        self.picker.cancel();
        self.workspace_scope = None;
        self.workspace_seeded = false;
        self.catalog_unavailable = false;
        self.machine_filter = None;
        self.extra_sessions = 0;
        self.catalog.clear();
        self.sources.clear();
        self.catalog_total = 0;
        self.contexts.clear();
        self.slots.clear();
        self.published.clear();
        self.epoch = None;
        self.clear_controls();
        self.enabled = false;
        self.cycle = false;
        self.due = None;
    }
    fn includes_machine(&self, machine: &str) -> bool {
        self.machine_filter
            .as_deref()
            .is_none_or(|id| id == machine)
    }
    pub(super) fn publish_filter(&self, state: &mut State) {
        state.home_agent_recovery = None;
        state.home_agent_filter = None;
        if self.enabled
            && state.surface == Surface::Home
            && let Some(roster) = &state.home_agents
            && let Some(fleet) = &state.fleet
            && self
                .machine_filter
                .as_ref()
                .is_none_or(|id| fleet.groups.iter().any(|g| &g.id == id))
        {
            state.home_agent_recovery = Some(self.recovery_capability(roster.revision));
            state.home_agent_filter =
                Some(crate::tmux_snapshot::home::machine_filter::Capability {
                    revision: roster.revision,
                    machine_id: self.machine_filter.clone(),
                });
        }
    }
    pub(super) fn busy(&self) -> bool {
        self.pool.busy()
    }
    /// The machines whose daemons push agent changes now, and whether one
    /// sent a notice. Push replaces the 5 s re-read only when every observed
    /// session's machine pushes; a notice re-reads now.
    pub(super) fn pushed(&mut self, pushing: &std::collections::BTreeSet<String>, notified: bool) {
        // No rows: nothing is pushed, nothing to read (review N2).
        self.pushed =
            !self.contexts.is_empty() && self.contexts.iter().all(|c| pushing.contains(&c.machine));
        if notified && self.enabled && !self.cycle && self.due.is_none() {
            self.due = Some(Instant::now());
        }
        if !self.pushed
            && self.enabled
            && !self.cycle
            && self.due.is_none()
            && self
                .contexts
                .iter()
                .any(|c| c.workspace.is_some() && c.readable)
        {
            // Push was lost: return to the periodic re-read.
            self.due = Some(Instant::now() + Duration::from_secs(5));
        }
    }
    pub(super) fn wait(&self) -> Option<Duration> {
        if self.held {
            return None;
        }
        self.due
            .map(|due| due.saturating_duration_since(Instant::now()))
    }
    pub(super) fn seed(&mut self, catalog: &FleetCatalog, machine: &str, label: &str) {
        self.catalog_total = catalog.sessions.iter().map(|g| g.sessions.len()).sum();
        self.catalog = contexts(
            catalog,
            machine,
            label,
            None,
            true,
            MAX_AGENT_OBSERVATION_SESSIONS,
        );
    }
    pub(super) fn renamed(&mut self, machine: &str, target: &Target, name: &str) {
        for context in (self.catalog.iter_mut())
            .chain(&mut self.contexts)
            .chain(self.slots.iter_mut().map(|slot| &mut slot.context))
            .filter(|c| c.machine == machine && c.scope == target.scope && c.live == target.live)
        {
            name.clone_into(&mut context.session_label);
        }
    }
    fn configure(
        &mut self,
        contexts: Vec<Context>,
        total: usize,
        workspace: bool,
        incomplete_routes: usize,
        now: Instant,
    ) -> bool {
        let contexts: Vec<_> = contexts.into_iter().take(self.session_limit()).collect();
        if self.enabled
            && self.contexts == contexts
            && self.total == total
            && self.workspace == workspace
            && self.incomplete_routes == incomplete_routes
        {
            // Back from a drop on the same sessions: one re-read replaces the
            // last-known rows, as a fresh load would.
            if std::mem::take(&mut self.stale) {
                self.due = Some(now);
                self.rereading = true;
            }
            return false;
        }
        // Card #885: a changed set of sessions keeps every other session's
        // rows. Only new sessions load; a drop's rows are all read again.
        let stale = std::mem::take(&mut self.stale);
        let full = stale || self.cycle || std::mem::take(&mut self.reread_all);
        self.rereading = stale;
        self.pool.cancel();
        self.contexts = contexts;
        self.total = total;
        self.workspace = workspace;
        self.incomplete_routes = incomplete_routes;
        self.enabled = true;
        let unread = self.keep_slots();
        self.clear_controls();
        self.cycle = false;
        if full || unread {
            self.due = Some(now);
            self.partial = !full;
        } else if self.due.is_none() && !self.pushed && self.periodic() {
            self.due = Some(now + Duration::from_secs(5));
        }
        true
    }
    /// A re-read of the same sessions keeps every shown observation until its
    /// replacement arrives, so rows never blank while they reload (card #716).
    /// One session's observation from batch `epoch`. The same agents again
    /// change nothing: no publication, and the rows keep their keys.
    fn apply(
        &mut self,
        key: &str,
        epoch: uuid::Uuid,
        result: Result<AgentObservation, herdr_client::tmux_daemon::AgentObservationError>,
    ) -> bool {
        if self.epoch != Some(epoch) || self.pushed_keys.contains(key) {
            return false;
        }
        let Some(slot) = self.slots.iter_mut().find(|slot| slot.context.key == key) else {
            return false;
        };
        if let (Observed::Ready(old), Ok(new)) = (&slot.observed, &result)
            && old == new
            && !slot.last_known
        {
            return false;
        }
        slot.observed = result.map_or(Observed::Failed, Observed::Ready);
        slot.epoch = Some(epoch);
        slot.last_known = false;
        true
    }
    fn suspend(&mut self) -> bool {
        if !self.enabled {
            return false;
        }
        self.pool.cancel();
        self.enabled = false;
        self.stale = false;
        self.rereading = false;
        self.partial = false;
        self.reread_all = false;
        self.reread.clear();
        self.pushed_keys.clear();
        self.slots.clear();
        self.published.clear();
        self.epoch = None;
        self.clear_controls();
        self.cycle = false;
        self.due = None;
        true
    }
    fn poll(&mut self, eligible: bool, now: Instant) -> bool {
        let mut changed = false;
        for event in self.pool.poll() {
            changed |= self.apply(&event.key, event.epoch, event.result);
        }
        if self.cycle && !self.pool.busy() {
            self.cycle = false;
            changed |= std::mem::take(&mut self.rereading);
            self.due = (!self.pushed && self.periodic()).then_some(now + Duration::from_secs(5));
        }
        let due = self.due.is_some_and(|due| now >= due);
        if eligible && !self.pool.busy() && (due || !self.reread.is_empty()) {
            let requests = if due {
                self.refresh_slots();
                let partial = std::mem::take(&mut self.partial);
                self.requests(partial)
            } else {
                self.reread_requests()
            };
            self.reread.clear();
            self.pushed_keys.clear();
            match self.pool.replace(requests) {
                Ok(epoch) => self.epoch = Some(epoch),
                Err(_) => {
                    self.published.clear();
                    self.epoch = None;
                    self.clear_controls();
                    for slot in &mut self.slots {
                        slot.observed = Observed::Failed;
                    }
                }
            }
            self.cycle = true;
            self.due = None;
            changed = true;
        }
        changed
    }
    fn resolve(&self, key: &str, revision: u64) -> Option<(Context, ObservedAgent)> {
        if !self.enabled
            || revision > self.revision
            || self
                .published
                .get(key)
                .is_none_or(|first| revision < *first)
        {
            return None;
        }
        for slot in self.slots.iter().filter(|s| !s.last_known) {
            if let Observed::Ready(result) = &slot.observed {
                for agent in &result.agents {
                    if self.row_key(slot, agent) == key && available(agent) {
                        return Some((slot.context.clone(), agent.clone()));
                    }
                }
            }
        }
        None
    }
    /// A row is its agent in one pane: the session context, the agent id and
    /// everything that proves the pane: its id, its native identity (server
    /// epoch and pane birth id) and its interaction endpoint's pane lifetime,
    /// each when present. An agent may be proven by its endpoint alone, and
    /// its id can come back in another pane. A change of state (activity,
    /// attention) keeps the key, so a click on the row as it was painted still
    /// opens that agent (#764: a busy agent changed state between paint and
    /// click, and the click was dropped). Any change of the pane is another
    /// row.
    fn row_key(&self, slot: &Slot, agent: &ObservedAgent) -> String {
        let pane = agent.pane_id.as_deref().unwrap_or_default();
        let native = (agent.native_identity.as_ref()).map_or_else(String::new, |pane| {
            format!("{}/{}", pane.server_epoch, pane.pane_birth_id)
        });
        let lifetime = (agent.interaction_endpoint.as_ref())
            .map_or("", |endpoint| endpoint.pane_lifetime_id.as_str());
        format!(
            "{}\0{}\0{pane}\0{native}\0{lifetime}",
            slot.context.key, agent.id
        )
    }
    /// The row's agent is still observed, but its pane is not the one the row
    /// named: the click is refused with this notice, never opened elsewhere.
    pub(super) fn moved(&self, key: &str) -> Option<&'static str> {
        if !self.enabled {
            return None;
        }
        for slot in self.slots.iter().filter(|s| !s.last_known) {
            let Observed::Ready(result) = &slot.observed else {
                continue;
            };
            for agent in &result.agents {
                let prefix = format!("{}\0{}\0", slot.context.key, agent.id);
                let current = self.row_key(slot, agent);
                if !key.starts_with(&prefix) || current == key {
                    continue;
                }
                // The pane id, then each proof of the pane.
                let painted: Vec<&str> = key[prefix.len()..].split('\0').collect();
                let now: Vec<&str> = current[prefix.len()..].split('\0').collect();
                // The same pane id, and no proof that contradicts the painted
                // one (a proof only went missing or was added): the daemon
                // could not confirm the pane; it did not see another.
                let lost = painted.len() == now.len()
                    && painted.first() == now.first()
                    && (painted.iter().zip(&now).skip(1))
                        .all(|(was, is)| was.is_empty() || is.is_empty() || was == is);
                return Some(if lost { AGENT_UNCONFIRMED } else { AGENT_MOVED });
            }
        }
        None
    }
}
fn contexts(
    catalog: &FleetCatalog,
    machine: &str,
    label: &str,
    incarnation: Option<uuid::Uuid>,
    readable: bool,
    limit: usize,
) -> Vec<Context> {
    catalog
        .sessions
        .iter()
        .flat_map(|group| {
            group.sessions.iter().map(|session| Context {
                machine: machine.into(),
                machine_label: label.into(),
                incarnation,
                readable,
                catalog_identity: catalog.identity.clone(),
                key: format!(
                    "{}:{}:{}:{}:{}",
                    machine,
                    incarnation.map_or_else(String::new, |i| i.to_string()),
                    group.scope.server_id,
                    group.scope.generation,
                    session.live_session_id
                ),
                scope: group.scope.clone(),
                live: session.live_session_id.clone(),
                workspace: session.workspace_name.clone(),
                session_label: session.plain_name().to_owned(),
                server_label: catalog.servers.iter().find_map(|server| match server {
                    ServerRegistration::Online { scope, label } if scope == &group.scope => {
                        Some(label.clone())
                    }
                    _ => None,
                }),
                reconnecting: false,
            })
        })
        .take(limit.min(MAX_AGENT_OBSERVATION_SESSIONS))
        .collect()
}
fn available(agent: &ObservedAgent) -> bool {
    agent.pane_id.is_some()
        && (agent.native_identity.is_some() || agent.interaction_endpoint.is_some())
}
impl Local {
    /// The kept rows under the current request, so the sidebar shows them at
    /// once while the next session opens (card #885).
    pub(super) fn republish_kept_agents(&mut self) {
        if !self.agents.slots.is_empty() {
            let roster = self.agents.publication();
            self.publish_workspace_agents(roster);
        }
    }
    pub(super) fn filter_agents(
        &mut self,
        request: u64,
        revision: u64,
        machine: Option<String>,
    ) -> Result<(), Error> {
        if !self.foreground
            || self.state.surface != Surface::Home
            || self.state.home_phase != HomePhase::Live
            || self.state.request != request
            || !self.agents.control_current(revision)
            || self.state.home_agents.is_none()
            || machine
                .as_ref()
                .is_some_and(|id| self.background_fleet.agent_group(id).is_none())
        {
            return Ok(());
        }
        self.agents.machine_filter = machine;
        self.agents.suspend();
        self.state.home_agents = None;
        self.agent_tick()
    }
    pub(super) fn agent_tick(&mut self) -> Result<(), Error> {
        // While a stream or Home reconnects, the rows stay as last known,
        // and the state says so until the re-read after the drop completes.
        if self.recovery.is_some() || self.home.active() || self.agents.lane.active() {
            self.agents.pause();
            return self.publish_last_known();
        }
        // Card #876: the rows stay while the window is in the background.
        // Wiping them there made Home and the sidebar load them again from
        // nothing ("Discovering agents…") each time the window came back.
        let visible = self.background_fleet.allows_current()
            && ((self.state.surface == Surface::Home && self.state.home_phase == HomePhase::Live)
                || (self.state.surface == Surface::Workspace && self.active.is_some()));
        if !visible {
            let changed = self.agents.suspend() | self.agents.picker.cancel();
            // Retired reads still occupy slots while hidden; polling only reaps them.
            let _ = self.agents.pool.poll();
            if changed {
                self.state.home_agents = None;
                self.state.workspace_agents = None;
                self.state.workspace_fleet_agents = None;
                self.agents.workspace_scope = None;
                self.state.palette_agents = None;
                self.state.attention_agents = None;
                self.publish()?;
            }
            return Ok(());
        }
        let picking = self.agents.picker.active(self.state.request);
        if picking && self.agents.picker.failed {
            if self.agents.picker.dirty {
                self.state.home_agents = None;
                self.state.workspace_agents = None;
                self.state.workspace_fleet_agents = None;
                self.agents.workspace_scope = None;
                self.agents.picker_publication(&mut self.state);
                self.publish()?;
            }
            return Ok(());
        }
        let workspace = self.state.surface == Surface::Workspace;
        if workspace && !self.agents.workspace_seeded {
            self.agents.workspace_seeded = true;
            if let Some(snapshot) = self
                .sources
                .catalog_snapshot()?
                .filter(|s| self.catalog_identity.as_ref() == Some(&s.identity))
            {
                self.picker_catalog(&snapshot)?;
            } else {
                self.agents.catalog_unavailable = true;
            }
        }
        if self
            .agents
            .machine_filter
            .as_ref()
            .is_some_and(|id| self.background_fleet.agent_group(id).is_none())
        {
            self.agents.machine_filter = None;
            self.agents.suspend();
        }
        let includes_current =
            picking || workspace || self.agents.includes_machine(&self.machine_id);
        let mut sources =
            BTreeMap::from([(self.machine_id.clone(), self.sources.observation_source()?)]);
        let mut total = if includes_current {
            self.agents.catalog_total
        } else {
            0
        };
        let mut incomplete = usize::from(self.agents.catalog_unavailable);
        let mut view_contexts = if let Some(route) = self.active.as_ref().filter(|_| workspace) {
            let Some(identity) = self.catalog_identity.clone() else {
                return Ok(());
            };
            vec![Context {
                machine: self.machine_id.clone(),
                machine_label: self.machine_label.clone(),
                incarnation: None,
                readable: true,
                catalog_identity: identity,
                // The same key as the catalog's own context for this session,
                // so opening it keeps its rows (card #885).
                key: format!(
                    "{}::{}:{}:{}",
                    self.machine_id,
                    route.target.scope.server_id,
                    route.target.scope.generation,
                    route.target.live
                ),
                scope: route.target.scope.clone(),
                live: route.target.live.clone(),
                workspace: Some(route.workspace.clone()),
                session_label: self
                    .agents
                    .catalog
                    .iter()
                    .find(|c| c.scope == route.target.scope && c.live == route.target.live)
                    .map_or_else(
                        || plain_session_name(&route.workspace).to_owned(),
                        |c| c.session_label.clone(),
                    ),
                server_label: self
                    .agents
                    .catalog
                    .iter()
                    .find(|c| c.scope == route.target.scope && c.live == route.target.live)
                    .and_then(|c| c.server_label.clone()),
                reconnecting: false,
            }]
        } else if includes_current {
            self.agents
                .catalog
                .iter()
                .take(self.agents.session_limit())
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        if workspace {
            let active_in_catalog = view_contexts.first().is_some_and(|active| {
                self.agents
                    .catalog
                    .iter()
                    .any(|c| c.scope == active.scope && c.live == active.live)
            });
            if !active_in_catalog {
                total += view_contexts.len();
            }
            let remaining = self
                .agents
                .session_limit()
                .saturating_sub(view_contexts.len());
            let extra: Vec<_> = self
                .agents
                .catalog
                .iter()
                .filter(|c| {
                    !view_contexts
                        .iter()
                        .any(|active| active.scope == c.scope && active.live == c.live)
                })
                .take(remaining)
                .cloned()
                .collect();
            view_contexts.extend(extra);
        }
        {
            let mut seen = std::collections::BTreeSet::new();
            if let Some(identity) = self.catalog_identity.as_ref().filter(|_| includes_current) {
                seen.insert(identity.group_key(&self.machine_id).to_owned());
            }
            let mut routes = self.background_fleet.agent_routes()?;
            routes.sort_by_key(|route| route.source.is_none());
            for route in routes {
                if !workspace && !picking && !self.agents.includes_machine(route.machine) {
                    continue;
                }
                match self.background_fleet.agent_group(route.machine) {
                    None => continue, // Alias or omitted group; use the projected primary.
                    Some(false) => {
                        incomplete += 1;
                        continue;
                    }
                    Some(true) => {}
                }
                let Some(catalog) = route.catalog else {
                    incomplete += 1;
                    continue;
                };
                if !seen.insert(catalog.identity.group_key(route.machine).to_owned()) {
                    continue;
                }
                let readable = route.source.is_some();
                if !readable {
                    incomplete += 1;
                }
                total += catalog
                    .sessions
                    .iter()
                    .map(|g| g.sessions.len())
                    .sum::<usize>();
                if view_contexts.len() < self.agents.session_limit() {
                    view_contexts.extend(
                        contexts(
                            catalog,
                            route.machine,
                            route.label,
                            Some(route.incarnation),
                            readable,
                            self.agents.session_limit() - view_contexts.len(),
                        )
                        .into_iter()
                        .map(|context| Context {
                            reconnecting: route.reconnecting,
                            ..context
                        })
                        .take(self.agents.session_limit() - view_contexts.len()),
                    );
                }
                if let Some(source) = route.source {
                    sources.insert(route.machine.into(), source);
                }
            }
        }
        self.agents.sources = sources;
        let now = Instant::now();
        let mut changed = self
            .agents
            .configure(view_contexts, total, workspace, incomplete, now);
        // In the background only a daemon's notice reads; the periodic
        // re-read waits until the window is in front again.
        let reading = self.stage.is_none() && (self.foreground || self.agents.pushed);
        self.agents.held = !reading;
        changed |= self.agents.poll(reading, now);
        changed |= std::mem::take(&mut self.agents.push_changed);
        self.state.agents_last_known = self.agents.last_known();
        changed |= self.agents.picker.dirty;
        if changed && picking {
            self.state.home_agents = None;
            self.state.workspace_agents = None;
            self.state.workspace_fleet_agents = None;
            self.agents.workspace_scope = None;
            self.agents.picker_publication(&mut self.state);
            self.publish()?;
        } else if changed {
            self.agents.picker.dirty = false;
            self.state.palette_agents = None;
            self.state.attention_agents = None;
            let roster = self.agents.publication();
            if workspace {
                self.state.home_agents = None;
                self.publish_workspace_agents(roster);
            } else {
                self.state.workspace_agents = None;
                self.state.workspace_fleet_agents = None;
                self.agents.workspace_scope = None;
                self.state.home_agents = Some(roster);
            }
            self.publish()?;
        }
        Ok(())
    }
    pub(super) fn open_agent(&mut self, command: Command) -> Result<(), Error> {
        let (request, from_request, revision, key, session) = match command {
            Command::OpenAgent {
                request,
                from_request,
                roster_revision,
                key,
            } if self.state.surface == Surface::Home => {
                (request, from_request, roster_revision, key, None)
            }
            Command::OpenWorkspaceAgent {
                request,
                from_request,
                roster_revision,
                key,
                session_id,
            } if self.state.surface == Surface::Workspace => (
                request,
                from_request,
                roster_revision,
                key,
                Some(session_id),
            ),
            _ => return Ok(()),
        };
        if !self.foreground
            || from_request != self.state.request
            || request <= from_request
            || self.stage.is_some()
        {
            return Ok(());
        }
        let Some((context, agent)) = self.agents.resolve(&key, revision) else {
            let Some(notice) = self.agents.moved(&key) else {
                return Ok(());
            };
            if self.state.surface == Surface::Home {
                self.state.request = request;
                self.state.home_notice = Some(notice.into());
            } else {
                let before = std::mem::replace(&mut self.state.status, notice.into());
                self.agents.refused_status.get_or_insert(before);
            }
            return self.publish();
        };
        if session
            .as_ref()
            .is_some_and(|s| s != &context.live || self.state.selected_session.as_ref() != Some(s))
        {
            return Ok(());
        }
        if self.open_agent_target(request, context, agent)?
            && let Some(before) = self.agents.refused_status.take()
            && [AGENT_MOVED, AGENT_UNCONFIRMED].contains(&self.state.status.as_str())
        {
            // The refusal is over: the status says what it said before.
            self.state.status = before;
            self.publish()?;
        }
        Ok(())
    }
    fn open_agent_target(
        &mut self,
        request: u64,
        context: Context,
        agent: ObservedAgent,
    ) -> Result<bool, Error> {
        let selection = AgentSelection {
            catalog_identity: context.catalog_identity.clone(),
            live_session_id: context.live.clone(),
            workspace_name: context
                .workspace
                .clone()
                .ok_or(Error::Invalid("agent workspace missing"))?,
            agent,
        };
        if context.machine != self.machine_id {
            if let Some(incarnation) = context.incarnation {
                self.open_fleet_agent(
                    request,
                    context.machine,
                    incarnation,
                    context.scope,
                    selection,
                )?;
                return Ok(self.state.request == request);
            }
            return Ok(false);
        }
        self.open_observed_agent(request, context.scope, selection)
    }
}

/// A clicked agent row whose agent is now in another pane.
pub(super) const AGENT_MOVED: &str = "That agent is now in another pane. Select it again.";
/// A clicked agent row whose pane id is the same, but whose proof of the pane
/// went missing: the daemon could not confirm the pane.
pub(super) const AGENT_UNCONFIRMED: &str =
    "That agent's pane could not be confirmed. Select it again.";

#[cfg(test)]
#[path = "browser_native_local_agents_background_tests.rs"]
mod background_tests;
#[cfg(test)]
#[path = "browser_native_local_agents_background_wake_tests.rs"]
mod background_wake_tests;
#[cfg(test)]
#[path = "browser_native_local_quiet_link_fixture.rs"]
pub(super) mod quiet_link_fixture;
#[cfg(test)]
#[path = "browser_native_local_session_lane_tests.rs"]
mod session_lane_tests;
#[cfg(test)]
#[path = "browser_native_local_agents_tests.rs"]
mod tests;
