//! Local native catalog owner. No helper process, pipe codec or owner token enters
//! the terminal/UI loop. Development entry until remaining actions are migrated.
use super::*;
use crate::tmux_snapshot::session_let_go;
use herdr_client::{
    tmux_daemon::{
        CatalogAction, CatalogResult, CatalogSource, CatalogWorker, ServerRegistration,
        TerminalSelection, WorkerError,
    },
    tmux_handoff::ServerScope,
    tmux_stream::ViewerMode,
};
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Clone)]
struct Target {
    scope: ServerScope,
    live: String,
}
struct Route {
    id: String,
    request: u64,
    target: Target,
    workspace: String,
    /// #806: the window this stream is for, when the session is streamed by
    /// window, and the notice to show once it is up.
    window: Option<String>,
    notice: Option<&'static str>,
    /// #806: a window stream's own panes. `state.panes` then lists every
    /// window's panes, so the others can be offered; this is what the stream
    /// carries and what a rebind re-issues. Empty for a whole-session stream.
    window_panes: Vec<String>,
}
#[path = "browser_native_local_agents.rs"]
mod agents;
#[path = "browser_native_local_fleet.rs"]
mod background_fleet;
#[path = "browser_native_local_blocked.rs"]
mod blocked;
#[path = "browser_native_local_browser.rs"]
mod browser_controls;
#[path = "browser_native_local_catalog.rs"]
mod catalog;
#[path = "browser_native_local_commands.rs"]
mod commands;
#[path = "browser_native_local_editor.rs"]
mod editor;
#[path = "browser_native_local_history.rs"]
mod history;
#[path = "browser_native_local_creation.rs"]
mod local_creation;
#[path = "browser_native_local_navigation.rs"]
mod navigation;
#[path = "browser_native_local_outbox.rs"]
mod outbox;
#[path = "browser_native_local_owner.rs"]
mod owner;
#[path = "browser_native_local_preferences.rs"]
mod preferences;
#[path = "browser_native_local_reconnect.rs"]
mod reconnect;
#[path = "browser_native_local_machines.rs"]
mod registry;
#[path = "browser_native_local_remote_first.rs"]
mod remote_first;
#[path = "browser_native_local_routes.rs"]
mod routes;
#[path = "browser_native_local_topology.rs"]
mod topology;
#[path = "browser_native_local_watch.rs"]
mod watch;
pub(in crate::tmux_snapshot) use routes::Owner as NativeOwner;
#[path = "browser_native_local_drop.rs"]
mod drop_link;
#[path = "browser_native_local_home_recovery.rs"]
mod home_recovery;
#[path = "browser_native_local_new_session.rs"]
mod new_session;
#[path = "browser_native_local_open_retry.rs"]
mod open_retry;
#[path = "browser_native_local_pane_limit.rs"]
mod pane_limit;
#[path = "browser_native_local_park.rs"]
mod park;
#[path = "browser_native_local_home_quiet.rs"]
mod quiet;
#[path = "browser_native_local_rename.rs"]
mod rename;
#[path = "browser_native_local_resume.rs"]
mod resume;
#[path = "browser_native_local_split.rs"]
mod split;
#[path = "browser_native_local_stage.rs"]
mod stage;
#[path = "browser_native_local_supervise.rs"]
mod supervise;
#[path = "browser_native_local_window.rs"]
mod window;
use stage::Stage;
struct Local {
    machine_id: String,
    machine_label: String,
    catalog_identity: Option<herdr_client::tmux_daemon::CatalogIdentity>,
    /// The service version the current catalog reported (#831).
    service_version: Option<String>,
    worker: CatalogWorker,
    events: outbox::Events,
    state: State,
    targets: BTreeMap<String, Target>,
    stage: Option<Stage>,
    /// The newest place to save or find, until `stage` is free.
    waiting_history: Option<Stage>,
    submitted: bool,
    /// #806: the notice for the window chosen at open, until its route.
    window_notice: Option<&'static str>,
    active: Option<Route>,
    split: split::Reader,
    foreground: bool,
    presence_revision: u64,
    editor: editor::Gate,
    browser_controls: browser_controls::Gate,
    owner: owner::Gate,
    uncertain_create: Option<uuid::Uuid>,
    local_creation: local_creation::Gate,
    sessions: new_session::Sessions,
    agents: agents::Gate,
    appearance: Option<crate::tmux_snapshot::appearance::native::Owner>,
    recovery: Option<reconnect::Recovery>,
    flap: reconnect::Flap,
    empty_open: open_retry::EmptyOpen,
    sign_ins: blocked::SignIns,
    home: home_recovery::Recovery,
    background_fleet: background_fleet::Gate,
    registry: registry::Gate,
    preferences: preferences::Gate,
    navigation: navigation::Ledger,
    registry_worker: Option<CatalogWorker>,
    registry_dirty: bool,
    local_record: Option<PathBuf>,
    sources: NativeOwner,
    selected_profile: Option<herdr_client::tmux_daemon::SavedMachine>,
    /// The session to reopen after a restart of the terminal loop (#878).
    resume: Option<resume::Resume>,
    /// #978: the route Home parked, and the open route that may be parked.
    park: park::Park,
    /// The open session's panes as last listed, by id: a pane chosen while an
    /// open runs is still known, and a new stream's panes keep their names
    /// (#1013) until its layout arrives.
    listed_panes: BTreeMap<String, Choice>,
}
/// What a remote copy must come from: this machine, and the tmux session of
/// the open route, by its live id. The daemon names a copy by that session's
/// name in tmux; the name the window shows and the route's workspace name are
/// other names for it. A route the catalog does not list takes no copy.
fn remote_copy_scope(
    machine: &str,
    active: Option<&Route>,
    tmux_names: &BTreeMap<String, String>,
) -> crate::tmux_snapshot::remote_copy::Scope {
    let session = active.and_then(|route| tmux_names.get(&route.target.live).cloned());
    crate::tmux_snapshot::remote_copy::Scope {
        machine: machine.to_owned(),
        session,
    }
}
#[cfg(test)]
#[path = "browser_native_local_remote_copy_tests.rs"]
mod remote_copy_tests;
pub(in crate::tmux_snapshot) fn start(
    record: PathBuf,
    kitty: crate::tmux_snapshot::kitty_graphics::Store,
) -> Result<(Bridge, NativeOwner), Error> {
    start_source(
        CatalogSource::Local(record.clone()),
        Some(record),
        "local".into(),
        "Local".into(),
        kitty,
    )
}
#[cfg(unix)]
pub(in crate::tmux_snapshot) fn start_remote(
    way: impl Into<herdr_client::tmux_daemon::Route>,
    expected_environment: Option<String>,
    local_record: Option<PathBuf>,
    kitty: crate::tmux_snapshot::kitty_graphics::Store,
) -> Result<(Bridge, NativeOwner), Error> {
    let way = way.into();
    let label = way.address().chars().take(160).collect();
    let source = CatalogSource::remote(way, expected_environment);
    start_source(source, local_record, "native-ssh".into(), label, kitty)
}
fn start_source(
    source: CatalogSource,
    local_record: Option<PathBuf>,
    machine_id: String,
    machine_label: String,
    kitty: crate::tmux_snapshot::kitty_graphics::Store,
) -> Result<(Bridge, NativeOwner), Error> {
    let sources = NativeOwner::new(source.clone());
    let first = generation(
        &sources,
        source,
        local_record.clone(),
        machine_id.clone(),
        machine_label.clone(),
        None,
    )?;
    let owner = sources.clone();
    let mut first = Some(first);
    let start = move |seen: Option<&Seen>| match first.take() {
        Some(first) => Ok(first),
        None => restart(&owner, &local_record, &machine_id, &machine_label, seen),
    };
    let cleanup = sources.clone();
    let bridge = supervise::supervise(kitty, start, move || {
        let _ = cleanup.shutdown();
    });
    Ok((bridge, sources))
}
/// A restart (#878) starts on the source and machine the window was on.
fn restart(
    owner: &NativeOwner,
    local_record: &Option<PathBuf>,
    machine_id: &str,
    machine_label: &str,
    seen: Option<&Seen>,
) -> Result<supervise::Generation, Error> {
    let (source, id, label) = restart_target(owner, machine_id, machine_label)?;
    generation(owner, source, local_record.clone(), id, label, seen)
}
/// The source, machine id and label a restart starts on: the owner's
/// current ones, or the first machine's when the window never switched.
fn restart_target(
    owner: &NativeOwner,
    machine_id: &str,
    machine_label: &str,
) -> Result<(CatalogSource, String, String), Error> {
    let (id, label) =
        (owner.machine()?).unwrap_or_else(|| (machine_id.to_owned(), machine_label.to_owned()));
    Ok((owner.observation_source()?, id, label))
}
/// One catalog actor, its event channel and its command sink. `seen` is what
/// the window was shown when an earlier terminal loop ended.
fn generation(
    sources: &NativeOwner,
    source: CatalogSource,
    local_record: Option<PathBuf>,
    machine_id: String,
    machine_label: String,
    seen: Option<&Seen>,
) -> Result<supervise::Generation, Error> {
    let worker = CatalogWorker::spawn_source(source.clone())?;

    let (events, receiver) = mpsc::sync_channel(8);
    let (commands, input) = mpsc::sync_channel(32);
    let registry_worker = local_record
        .as_ref()
        .map(|record| CatalogWorker::spawn(record.clone()))
        .transpose()?;
    let split = split::Reader::from_source(source)?;
    let mut local = Local {
        machine_id,
        machine_label,
        catalog_identity: None,
        service_version: None,
        worker,
        events: events.into(),
        state: State {
            home_phase: HomePhase::Loading,
            status: "Loading sessions".into(),
            ..State::default()
        },
        targets: BTreeMap::new(),
        stage: Some(Stage::Servers),
        waiting_history: None,
        submitted: false,
        window_notice: None,
        active: None,
        split,
        foreground: true,
        presence_revision: 0,
        editor: Default::default(),
        browser_controls: Default::default(),
        owner: Default::default(),
        uncertain_create: None,
        local_creation: Default::default(),
        sessions: Default::default(),
        agents: Default::default(),
        appearance: None,
        recovery: None,
        flap: Default::default(),
        empty_open: Default::default(),
        sign_ins: Default::default(),
        home: Default::default(),
        background_fleet: Default::default(),
        registry: Default::default(),
        preferences: Default::default(),
        navigation: Default::default(),
        registry_worker,
        registry_dirty: false,
        local_record,
        sources: sources.clone(),
        selected_profile: None,
        resume: None,
        park: Default::default(),
        listed_panes: Default::default(),
    };
    if let Some(seen) = seen {
        local.resume_from(seen);
    }
    // Closed when the actor ends, by return or by unwinding.
    let (finished, done) = mpsc::channel::<()>();
    let actor = std::thread::Builder::new()
        .name("tmux-native-browser".into())
        .spawn(move || {
            let _finished = finished;
            if local.run(input).is_err() {
                eprintln!("tmux-ide: native catalog closed");
            }
        })?;
    let commands = watch::Commands::new(commands, actor.thread().clone());
    Ok(supervise::Generation {
        events: receiver,
        output: Box::new(move |command| commands.send(command)),
        done,
    })
}
impl Local {
    fn emit(&mut self, event: Incoming) -> Result<(), Error> {
        self.events.emit(event)
    }
    fn publish(&mut self) -> Result<(), Error> {
        self.pane_limit_superseded();
        let mut state = self.state.clone();
        // Home has no terminal stream to acknowledge focus. Once a route is
        // open, its controller remains the authority for presence admission.
        if self.active.is_none() {
            state.presence_revision = self.presence_revision;
        }
        self.refresh_workspace_agent_selection(&mut state);
        let picker_ready = self.catalog_identity.is_some()
            && ((state.surface == Surface::Home && state.home_phase == HomePhase::Live)
                || (state.surface == Surface::Workspace && self.active.is_some()));
        state.palette_supported = picker_ready;
        state.attention_supported = picker_ready;
        if let Some(owner) = &self.appearance {
            state.appearance = Some(owner.publication());
        }
        self.background_fleet.project(
            &mut state,
            &self.machine_id,
            self.catalog_identity.as_ref(),
        )?;
        self.agents.publish_filter(&mut state);
        self.published_preferences(&mut state);
        state.machines = Some(self.registry.publication());
        state.service = self.service_seen(&state)?;
        self.publish_tabs(&mut state);
        state.session_history = self.navigation.publication(state.request, self.foreground);
        state.reconnect_attempt = (self.recovery.as_ref().map(reconnect::Recovery::attempt))
            .or_else(|| {
                self.home
                    .attempt()
                    .filter(|_| state.surface == Surface::Home)
            });
        state.pane_held = self.recovery.as_ref().and_then(reconnect::Recovery::held);
        state.home_fault = state.surface == Surface::Home && self.home.fault().is_some();
        state.window_stream = (self.active.as_ref()).is_some_and(|route| route.window.is_some());
        state.remote_copy = remote_copy_scope(
            &self.machine_label,
            self.active.as_ref(),
            &self.sessions.tmux_names,
        );
        state.session_rename = self.sessions.renames.publication();
        state.session_notice = self.sessions.start.notice();
        state.act = home_recovery::act(self.home.fault(), &state);
        // Shown on Home only, and only while the list that reported it is
        // live: a terminal names its own service, which may be another
        // machine's.
        // New chat goes to this window's daemon, as its chats' lane does.
        state.chat_workspace = (self.active.as_ref())
            .filter(|_| herdr_client::tmux_daemon::serves_chat(self.service_version.as_deref()))
            .map(|route| route.workspace.clone());
        state.service_version = self.service_version.clone().filter(|_| {
            state.surface == Surface::Home
                && state.home_phase == HomePhase::Live
                && !state.home_fault
        });
        state.remote_session = self.remote_session();
        self.emit(Incoming::Catalog(Box::new(state)))
    }
    fn close(&mut self) -> Result<(), Error> {
        self.preferences.visits.detach();
        self.navigation.cancel();
        self.editor = Default::default();
        self.browser_controls = Default::default();
        self.state.browser_controls.clear();
        self.owner = Default::default();
        self.split.cancel();
        // #978: whatever ends this route ends a parked one too.
        self.close_parked()?;
        if let Some(Route { id, request, .. }) = self.active.take() {
            self.emit(Incoming::Handoff(Event::Close {
                version: 1,
                id,
                request,
            }))?;
        }
        Ok(())
    }
    /// Ends this link to open another session of the same daemon: the agent
    /// rows stay (card #885), so a switch only moves the highlight.
    fn navigate(&mut self) -> Result<(), Error> {
        self.home.quiet = Default::default();
        self.keep_agents();
        self.drop_link()
    }
    /// Ends this link and forgets what it showed: a refresh, another machine,
    /// or a different daemon. A recoverable drop uses [`Self::drop_link`].
    fn cancel(&mut self) -> Result<(), Error> {
        // A quiet try under way ends too: what follows is not its answer
        // (#853 review, A8: a machine selected meanwhile).
        self.home.quiet = Default::default();
        self.forget_agents();
        self.drop_link()
    }
    /// Ends this link's work but keeps what the window shows: agents, the
    /// catalog, targets and held frames stay until fresh data replaces them.
    fn drop_link(&mut self) -> Result<(), Error> {
        self.recovery = None;
        self.cancel_local_creation();
        self.cancel_remote_session();
        self.sources.cancel_catalog_read()?;
        self.sources.cancel_setup()?;
        self.fleet_cancel_control();
        self.cancel_preferences()?;
        self.cancel_registry();
        self.cancel_new_session();
        self.worker.cancel();
        self.stage = None;
        self.submitted = false;
        self.close()
    }
    fn unavailable(&mut self, status: &'static str) -> Result<(), Error> {
        self.cancel()?;
        self.home.quiet = Default::default();
        self.state = State {
            request: self.state.request,
            home_phase: HomePhase::Unavailable,
            status: status.into(),
            // Why ssh could not reach the machine stays until the next try.
            ssh_failure: self.state.ssh_failure.take(),
            other_machine: self.state.other_machine.take(),
            ..State::default()
        };
        self.publish()
    }
    fn home(&mut self, request: u64) -> Result<(), Error> {
        self.background_fleet.refresh();
        self.sessions.start.forget_failure();
        self.local_creation_asked_again();
        self.begin_home(request, false)?;
        self.remote_session_refresh();
        Ok(())
    }
    fn begin_home(&mut self, request: u64, profile_verified: bool) -> Result<(), Error> {
        self.restart_discovery(profile_verified)?;
        self.state = State {
            request,
            home_phase: HomePhase::Loading,
            status: "Loading sessions".into(),
            ..State::default()
        };
        self.publish()
    }
    /// A fresh discovery from the daemon record on. What the window shows is the
    /// caller's: Home resets it, a reconnect keeps it.
    fn restart_discovery(&mut self, profile_verified: bool) -> Result<(), Error> {
        self.cancel()?;
        self.sources.reset_catalog()?;
        // Starting over: nothing read before this answers what follows.
        herdr_client::tmux_daemon::forget_known_servers();
        // Explicit refresh may discover a replacement owner; an existing request
        // never crosses that identity boundary or replays into the new owner.
        self.worker.reset();
        self.split.reset();
        self.targets.clear();
        self.catalog_identity = None;
        self.service_version = None;
        self.home = Default::default();
        self.preferences.refresh();
        self.stage = Some(if self.selected_profile.is_some() && !profile_verified {
            self.registry.begin();
            Stage::VerifyProfile
        } else {
            Stage::Servers
        });
        Ok(())
    }
    /// Whether a terminal lease may be requested now.
    fn lease_allowed(&self) -> bool {
        self.foreground || self.recovery.is_some()
    }
    fn open(&mut self, request: u64, key: String, preferred: Option<String>) -> Result<(), Error> {
        if !self.background_fleet.allows_current() {
            return Ok(());
        }
        let Some(target) = self.targets.get(&key).cloned() else {
            return Ok(());
        };
        if self.home_open_blocked()?
            || self.pane_limit_refused(request, &key)?
            || self.name_refused(request, &target)?
        {
            return Ok(());
        }
        // #978: Back to the route Home parked resumes it; taken first, so
        // ending this link leaves it be.
        let resumed = self.take_resumable(&target, preferred.as_deref());
        self.navigate()?;
        self.state.request = request;
        self.state.surface = Surface::Workspace;
        self.state.sessions = self
            .state
            .sessions
            .iter()
            .filter_map(|choice| {
                let entry = self.targets.get(&choice.id)?;
                if entry.scope != target.scope {
                    return None;
                }
                let mut choice = choice.clone();
                choice.id = entry.live.clone();
                Some(choice)
            })
            .collect();
        let aliases: Vec<_> = self
            .targets
            .values()
            .filter(|entry| entry.scope == target.scope)
            .cloned()
            .collect();
        for entry in aliases {
            self.targets.insert(entry.live.clone(), entry);
        }
        // Another session may have panes with the same ids.
        if self.state.selected_session.as_ref() == Some(&target.live) {
            self.remember_panes();
            self.mark_reopened(&target)?;
        } else {
            self.listed_panes.clear();
        }
        self.state.panes.clear();
        self.state.selected_session = Some(target.live.clone());
        self.state.selected_pane = None;
        if let Some(parked) = resumed {
            self.republish_kept_agents();
            return self.resumed(parked);
        }
        self.state.status = "Opening terminal".into();
        self.stage = Some(Stage::Open { target, preferred });
        self.republish_kept_agents();
        self.publish()
    }
    fn run(mut self, input: mpsc::Receiver<Command>) -> Result<(), Error> {
        self.appearance = crate::tmux_snapshot::appearance::native::Owner::from_environment(
            self.local_record.clone(),
        );
        self.state.appearance = self.appearance.as_ref().map(|owner| owner.publication());
        self.sources.start_watch(self.local_record.clone())?;
        self.publish()?;
        let _listening = session_let_go::listen();
        let mut failures = 0u32;
        loop {
            match self.turn(&input) {
                Ok(None) => failures = 0,
                Ok(Some(result)) => return result,
                Err(error) => {
                    failures = failures.saturating_add(1);
                    self.survive(error)?;
                    if failures > 1 {
                        // A fault that repeats every turn must not spin the actor.
                        let backoff = 50u64 << failures.min(5);
                        std::thread::sleep(Duration::from_millis(backoff));
                    }
                }
            }
        }
    }
    /// One catalog error is a status and a reconnect, never the end of the actor.
    /// Only a gone terminal loop ends it: nothing is left to show a recovery.
    fn survive(&mut self, error: Error) -> Result<(), Error> {
        if outbox::closed(&error) {
            return Err(error);
        }
        eprintln!(
            "tmux-ide: native catalog recovered from: {}",
            rejection_reason(&error)
        );
        let reconnecting = if self.recovery.is_some() {
            self.reconnect_retry(reconnect::Failure::Other)
        } else if self.active.is_some() {
            self.reconnect_start()
        } else {
            Err(error)
        };
        match reconnecting {
            Ok(()) => Ok(()),
            // A gone terminal loop fails this publication too, and ends the actor.
            // Nothing was open: Home says so, and keeps loading quietly until
            // a load succeeds, so the notice needs no click either.
            Err(_) => {
                match self
                    .unavailable_retrying("Something went wrong. Refresh sessions to try again.")
                {
                    Err(error) if outbox::closed(&error) => Err(error),
                    _ => Ok(()),
                }
            }
        }
    }
    /// One pass of the actor. `Some` ends it with that result.
    fn turn(
        &mut self,
        input: &mpsc::Receiver<Command>,
    ) -> Result<Option<Result<(), Error>>, Error> {
        self.events.flush()?;
        loop {
            match input.try_recv() {
                Ok(command) => self.command(command)?,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return Ok(Some(self.cancel())),
            }
        }
        if self.browser_controls_tick().is_err() {
            // Optional browser chrome must never tear down terminal delivery.
            self.browser_controls = Default::default();
            self.state.browser_controls.clear();
            self.publish()?;
        }
        self.setup_tick()?;
        self.watch_tick()?;
        self.fleet_tick()?;
        self.selected_catalog_tick()?;
        self.sign_in_tick()?;
        self.reconnect_tick()?;
        self.empty_open_tick()?;
        self.let_go_tick()?;
        self.home_recovery_tick()?;
        self.quiet_tick()?;
        if !self.submitted
            && let Some(stage) = &self.stage
        {
            // No new interactive lease for an inactive window, except to put
            // back the stream it already had (the daemon is told its presence).
            let renaming = (stage.session()).is_some_and(Self::renaming);
            if !renaming && (self.lease_allowed() || !matches!(stage, Stage::Issue { .. })) {
                let action = stage.action();
                let worker = if stage.local_owner() {
                    self.registry_worker.as_mut()
                } else {
                    Some(&mut self.worker)
                };
                let Some(worker) = worker else {
                    let selecting = matches!(
                        stage,
                        Stage::AddMachine { .. } | Stage::MachineSelection { .. }
                    );
                    self.stage = None;
                    self.registry.finish(Err(
                        herdr_client::tmux_daemon::Error::LocalAuthorityRequired,
                    ));
                    if selecting {
                        self.unavailable("Saved machines require a local daemon record")?;
                    } else {
                        self.publish()?;
                    }
                    return Ok(None);
                };
                match worker.submit(action) {
                    Ok(()) => self.submitted = true,
                    Err(WorkerError::Busy) => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        let result = if self.stage.as_ref().is_some_and(Stage::local_owner) {
            self.registry_worker
                .as_mut()
                .map(CatalogWorker::poll)
                .transpose()?
                .flatten()
        } else {
            self.worker.poll()?
        };
        if let Some(result) = result {
            self.submitted = false;
            if let Some(stage) = self.stage.take() {
                match result {
                    Ok(result) => self.completed(stage, result)?,
                    Err(error)
                        if matches!(
                            stage,
                            Stage::LocalProve
                                | Stage::LocalCreate { .. }
                                | Stage::LocalCatalog { .. }
                        ) =>
                    {
                        self.local_creation_failed(stage, error)?
                    }
                    Err(error)
                        if matches!(
                            stage,
                            Stage::RemoteCreate(_) | Stage::RemoteCatalog { .. }
                        ) =>
                    {
                        self.remote_session_failed(stage, error)?
                    }
                    Err(_) if matches!(stage, Stage::Preferences { .. }) => {
                        self.preference_failed()?
                    }
                    Err(error) if stage.registry() => self.registry_stage_failed(&stage, error)?,
                    Err(_) if matches!(stage, Stage::Owner { .. }) => {
                        if let Stage::Owner { request, .. } = stage {
                            self.owner_completed(request, None)?;
                        }
                    }
                    Err(error) if matches!(stage, Stage::Editor { .. }) => {
                        if let Stage::Editor { request, .. } = stage {
                            self.editor_completed(request, Err(error))?;
                        }
                    }
                    Err(error) if matches!(stage, Stage::History { .. }) => {
                        if let Stage::History {
                            id,
                            request,
                            operation_id,
                            ..
                        } = stage
                        {
                            self.emit(Incoming::History(Response::from_native(
                                id,
                                request,
                                operation_id,
                                Err(error),
                            )))?;
                        }
                    }
                    Err(error) if matches!(stage, Stage::PlanSession(_) | Stage::Create { .. }) => {
                        self.session_failed(stage, error)?
                    }
                    Err(error) if self.home.quiet.probing() && matches!(stage, Stage::Servers) => {
                        self.quiet_failed(&error)?
                    }
                    Err(error) if self.home.active() && matches!(stage, Stage::Servers) => {
                        self.home_catalog_failed(error)?
                    }
                    Err(error) => self.stage_failed(stage, &error)?,
                }
            }
        }
        self.start_waiting_history();
        self.rename_tick()?;
        self.start_waiting_session();
        self.first_click_tick()?;
        if let Some(response) = self.split.poll(self.active.as_ref())? {
            self.emit(Incoming::Split(response))?;
        }
        self.preference_tick()?;
        self.agent_tick()?;
        if self.recovery.as_ref().is_some_and(|r| r.waiting()) && self.stage.is_none() {
            match input.recv_timeout(Duration::from_millis(50)) {
                Ok(command) => self.command(command)?,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(Some(self.cancel())),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        } else if !self.events.pending()
            && !self.sources.catalog_busy()?
            && !self.background_fleet.busy()
            && !self.split.busy()
            && !self.agents.busy()
            && !self.sessions.renames.busy()
            && (self.stage.is_none()
                || (!self.lease_allowed()
                    && !self.submitted
                    && matches!(self.stage, Some(Stage::Issue { .. }))))
        {
            // Idle catalogs have no polling timer. Only outstanding HTTP
            // work needs periodic mailbox checks; terminal IO has its own loop.
            // Both commands and registry notifications unpark this actor.
            // The unpark token closes the mailbox-check/begin-wait race.
            if let Some(wait) = self
                .fleet_recovery_wait()
                .into_iter()
                .chain(self.home_recovery_wait())
                .chain(self.empty_open_wait())
                .chain(self.sign_in_wait())
                .chain(self.sources.catalog_recheck_wait())
                .chain(self.catalog_lane_wait())
                .chain(self.agents.wait())
                .min()
            {
                std::thread::park_timeout(wait);
            } else {
                std::thread::park();
            }
        } else {
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(None)
    }
    fn completed(&mut self, stage: Stage, result: CatalogResult) -> Result<(), Error> {
        match (stage, result) {
            (Stage::AgentOpen { target, .. }, CatalogResult::AgentOpened(opened)) => {
                return self.opened(
                    target,
                    opened.workspace_name,
                    opened.panes,
                    opened.windows,
                    Some(opened.selected),
                    None,
                );
            }
            (Stage::LocalProve, CatalogResult::LocalSessionProof(proof)) => {
                self.local_creation_proved(proof)?
            }
            (Stage::LocalCreate { proof, .. }, CatalogResult::Created(receipt)) => {
                self.stage = Some(Stage::LocalCatalog { proof, receipt });
                self.state.status = "Finding created session".into();
                self.publish()?;
            }
            (Stage::LocalCatalog { receipt, .. }, CatalogResult::FleetCatalog(snapshot)) => {
                self.local_creation_catalog(receipt, snapshot)?
            }
            (Stage::RemoteCreate(request), CatalogResult::Created(receipt)) => {
                self.remote_session_created(request.daemon, receipt)?
            }
            (Stage::RemoteCatalog { daemon, receipt }, CatalogResult::FleetCatalog(snapshot)) => {
                self.remote_session_listed(daemon, receipt, snapshot)?
            }
            (Stage::Preferences { .. }, CatalogResult::FleetPreferences { state, owner }) => {
                self.preference_received(state, owner)?
            }
            (Stage::AddMachine { .. }, CatalogResult::MachinePrepared(value)) => {
                self.machine_prepared(value)?
            }
            (Stage::VerifyProfile, CatalogResult::SavedMachines(value)) => {
                self.registry_received(value)?;
                if self.selected_profile.is_some() {
                    self.stage = Some(Stage::Servers);
                }
            }
            (Stage::MachineSelection { expected, id }, CatalogResult::SavedMachines(value)) => {
                self.machine_selected(expected, id, value)?;
            }
            (Stage::Machines { .. }, CatalogResult::SavedMachines(value)) => {
                self.registry_received(value)?;
            }
            (Stage::Owner { request, .. }, CatalogResult::PaneCreated(receipt)) => {
                self.owner_completed(request, Some(receipt))?
            }
            (Stage::Editor { request, .. }, CatalogResult::EditorOpened) => {
                self.editor_completed(request, Ok(()))?
            }
            (Stage::PlanSession(start), CatalogResult::SessionPlanned(plan)) => {
                self.session_planned(start, plan)
            }
            (Stage::Create { start, plan, again }, CatalogResult::Created(receipt)) => {
                self.session_created(start, plan, again, receipt)?
            }
            (
                Stage::History {
                    id,
                    request,
                    operation_id,
                    ..
                },
                CatalogResult::History(result),
            ) => {
                if self
                    .active
                    .as_ref()
                    .is_some_and(|r| r.id == id && r.request == request)
                {
                    self.emit(Incoming::History(Response::from_native(
                        id,
                        request,
                        operation_id,
                        Ok(result),
                    )))?;
                }
            }
            (Stage::Servers, CatalogResult::FleetCatalog(snapshot)) => {
                self.home_recovered();
                self.receive_catalog(snapshot, true)?
            }
            (
                Stage::Open { target, preferred },
                CatalogResult::Opened {
                    workspace_name,
                    panes,
                    windows,
                },
            ) => {
                if panes.is_empty() {
                    return self.opened_without_panes(target, preferred);
                }
                return self.opened(target, workspace_name, panes, windows, preferred, None);
            }
            (
                Stage::Open { target, preferred },
                CatalogResult::Attached {
                    workspace_name,
                    panes,
                    windows,
                    stream,
                },
            ) => {
                if panes.is_empty() {
                    return self.opened_without_panes(target, preferred);
                }
                return self.opened(target, workspace_name, panes, windows, preferred, stream);
            }
            (
                Stage::Issue {
                    target,
                    panes,
                    selected,
                    workspace,
                    window,
                    ..
                },
                CatalogResult::Issued(capability),
            ) => self.issued(target, workspace, panes, selected, window, capability)?,
            _ => {
                return Err(Error::Invalid(
                    "native catalog result did not match its request",
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "browser_native_local_agent_idle_live_tests.rs"]
mod agent_idle_live_tests;
#[cfg(test)]
#[path = "browser_native_local_blocked_tests.rs"]
mod blocked_tests;
#[cfg(test)]
#[path = "browser_native_local_fault_log_live_tests.rs"]
mod fault_log_live_tests;
#[cfg(test)]
#[path = "browser_native_local_history_live_tests.rs"]
mod history_live_tests;
#[cfg(test)]
#[path = "browser_native_local_home_live_tests.rs"]
mod home_live_tests;
#[cfg(test)]
#[path = "browser_native_local_home_reconnect_live_tests.rs"]
mod home_reconnect_live_tests;
#[cfg(all(test, unix))]
#[path = "browser_native_local_idle_fleet_live_tests.rs"]
mod idle_fleet_live_tests;
#[cfg(test)]
#[path = "browser_native_local_loop_end_tests.rs"]
mod loop_end_tests;
#[cfg(test)]
#[path = "browser_native_local_old_daemon_live_tests.rs"]
mod old_daemon_live_tests;
#[cfg(test)]
#[path = "browser_native_local_open_live_tests.rs"]
mod open_live_tests;
#[cfg(test)]
#[path = "browser_native_local_reconnect_live_tests.rs"]
mod reconnect_live_tests;
#[cfg(test)]
#[path = "browser_native_local_restart_live_tests.rs"]
mod restart_live_tests;
#[cfg(all(test, unix))]
#[path = "browser_native_local_ssh_failure_tests.rs"]
mod ssh_failure_tests;
#[cfg(test)]
#[path = "browser_native_local_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "browser_native_local_topology_live_tests.rs"]
mod topology_live_tests;
#[cfg(test)]
#[path = "browser_native_local_window_live_tests.rs"]
mod window_live_tests;
