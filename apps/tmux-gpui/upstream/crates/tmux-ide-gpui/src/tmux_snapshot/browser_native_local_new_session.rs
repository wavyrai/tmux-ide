//! A new session at once (#1156): a click starts it and opens it.
//!
//! The app chooses the name, since every daemon wants one. It first reads
//! which names are taken and, beside an open session, the folder to start in
//! ([`Stage::PlanSession`]), and then sends one request ([`Stage::Create`]).
//! The window shows the click before the answer, so each one gets an answer:
//! the session, or why there is none and "Try again".
use super::*;
use crate::tmux_snapshot::browser::{NewSessionFrom, SessionNotice};
use herdr_client::tmux_daemon::{CreatedSession, EditorTarget, Error as DaemonError, SessionPlan};

/// How often a name may turn out to be taken: another window or a person in
/// tmux was first.
const TRIES: usize = 5;
const NO_SERVER: &str = "Couldn't create a session: tmux on this machine doesn't answer.";
const MAYBE_MADE: &str = "tmux-ide's service restarted. The session may have been created.";
/// The service answered, but not whether there is a session. Not that a second
/// one can't come: services up to 2.9.38 can still make one after a restart
/// and another name.
pub(super) fn not_said(machine: Option<&str>) -> String {
    let there = machine.map_or(String::new(), |machine| format!(" on {machine}"));
    format!(
        "It isn't clear whether the session was created{there}. Look for it in the list, or try again."
    )
}
/// "Try again" waits for the server that was asked.
const NOT_BACK: &str =
    "The tmux server that was asked doesn't answer. The session may have been created.";
const NOT_FOUND: &str = "The new session isn't in the list yet.";

/// What a click asked for.
#[derive(Clone, PartialEq)]
pub(super) struct Start {
    machine: String,
    scope: ServerScope,
    /// The pane in front of the person: the session starts in its folder.
    beside: Option<EditorTarget>,
    /// Names that turned out to be taken.
    refused: Vec<String>,
    /// The folder of that pane, when no session could start in it.
    left: Option<String>,
}
/// What a person does with sessions as such: start one, rename one.
#[derive(Default)]
pub(super) struct Sessions {
    pub(super) start: Gate,
    pub(super) renames: rename::Gate,
    /// The names in tmux of the sessions of Home's machine, by live id. The
    /// window shows [`herdr_client::tmux_daemon::Session::plain_name`]; the
    /// daemon marks a remote copy with this one.
    pub(super) tmux_names: BTreeMap<String, String>,
}
impl Start {
    fn on(machine: String, scope: ServerScope) -> Self {
        Self {
            machine,
            scope,
            beside: None,
            refused: Vec::new(),
            left: None,
        }
    }
    /// The same session in the home folder, since `folder` can't be used.
    fn at_home(mut self, folder: String) -> Self {
        self.beside = None;
        self.left = Some(folder);
        self
    }
    /// A pane can stay in a folder that was deleted or closed off since. The
    /// daemon would refuse it without saying why. Another machine's folders
    /// can't be seen from here.
    fn sees_gone(&self, folder: &str) -> bool {
        self.machine == "local" && !std::path::Path::new(folder).join(".").is_dir()
    }
    pub(super) fn plan(&self) -> CatalogAction {
        CatalogAction::PlanSession {
            scope: self.scope.clone(),
            beside: self.beside.clone(),
            refused: self.refused.clone(),
        }
    }
    pub(super) fn scope(&self) -> &ServerScope {
        &self.scope
    }
}
#[derive(Default)]
pub(super) struct Gate {
    /// A click that waits for the catalog worker to be free.
    /// With a request that was made before, that one goes again.
    waiting: Option<(Start, Option<Before>)>,
    failed: Option<Failed>,
    said: Option<SessionNotice>,
}
/// What "Try again" asks for once more: the same name in the same folder.
#[derive(Clone)]
struct Before {
    plan: SessionPlan,
    /// Its answer never came. It goes again as it is, and the daemon answers
    /// with the session it made, if it did.
    maybe_made: bool,
}
struct Failed {
    /// None when there was no server to start it on.
    start: Option<Start>,
    before: Option<Before>,
    why: String,
    /// The machine Home showed; elsewhere it says nothing.
    on: String,
}
/// What Home does after a failure.
enum Then {
    Stay,
    /// The list may be old.
    Read,
    /// The daemon didn't answer.
    Reconnect(DaemonError),
}
impl Gate {
    /// A person asked for the list and reads there what became of it.
    pub(super) fn forget_failure(&mut self) {
        self.failed = None;
    }
    /// What a person has to know about the session they just got.
    pub(super) fn notice(&self) -> Option<SessionNotice> {
        self.said.clone()
    }
}
impl Local {
    pub(super) fn new_session(&mut self, request: u64, from: NewSessionFrom) -> Result<(), Error> {
        if request <= self.state.request {
            return Ok(());
        }
        if self.sessions.start.waiting.is_some() || self.starting_session() {
            // One click, one session: the first one answers this one too.
            self.state.request = request;
            return self.publish();
        }
        let (start, before) = match from {
            NewSessionFrom::Server(token) => (self.server_start(&token), None),
            NewSessionFrom::Selected => {
                let start = self.state.selected_server.as_ref().map(|server| {
                    let scope = ServerScope {
                        server_id: server.server_id.clone(),
                        generation: server.generation.clone(),
                    };
                    Start::on(server.machine_id.clone(), scope)
                });
                (start, None)
            }
            NewSessionFrom::Again => match self.sessions.start.failed.take() {
                None => {
                    self.state.request = request;
                    return self.publish();
                }
                Some(Failed { start, before, .. }) => self.once_more(start, before),
            },
        };
        match start {
            Some(start) if !self.can_ask(&start, before.as_ref()) => {
                self.no_server(request, Some(start), before, NOT_BACK)
            }
            Some(start) if self.foreground && self.background_fleet.allows_current() => {
                self.start_session(request, start, before)
            }
            start => self.no_server(request, start, before, NO_SERVER),
        }
    }
    /// The generation is the service's, not tmux's: one that restarted may
    /// have made the session before it ended, and tmux still has it then. So
    /// a request without an answer goes to the new one as it is, and gives
    /// that session or makes it. Another server knows nothing of it, so it
    /// waits for its own ([`Self::can_ask`]).
    fn once_more(
        &self,
        start: Option<Start>,
        before: Option<Before>,
    ) -> (Option<Start>, Option<Before>) {
        let Some(mut start) = start else {
            return (self.any_server(), before);
        };
        if start.machine != self.machine_id {
            return (Some(start), before);
        }
        match self.online(&start.scope.server_id) {
            Some(scope) if scope == start.scope => (Some(start), before),
            Some(scope) => {
                start.scope = scope;
                (Some(start), before)
            }
            None if before.as_ref().is_some_and(|before| before.maybe_made) => {
                (Some(start), before)
            }
            None => (self.any_server(), before),
        }
    }
    /// A request that may have made its session goes only to the server it
    /// went to, and only as it was: not by way of another machine's catalog,
    /// which starts a new one.
    fn can_ask(&self, start: &Start, before: Option<&Before>) -> bool {
        before.is_none_or(|before| !before.maybe_made)
            || (self.listed()
                && start.machine == self.machine_id
                && self.online(&start.scope.server_id).is_some())
    }
    /// The catalog of Home's machine is in.
    fn listed(&self) -> bool {
        self.catalog_identity.is_some()
            && (self.state.surface == Surface::Workspace
                || self.state.home_phase == HomePhase::Live)
    }
    fn any_server(&self) -> Option<Start> {
        let group = self.state.fleet.as_ref()?.groups.first()?;
        let scope = group.servers.iter().find_map(|s| self.online(&s.id))?;
        Some(Start::on(self.machine_id.clone(), scope))
    }
    fn starting_session(&self) -> bool {
        matches!(
            self.stage,
            Some(Stage::PlanSession(_) | Stage::Create { .. })
        )
    }
    /// The click can't start anything. It is answered, or the window would
    /// wait for it.
    fn no_server(
        &mut self,
        request: u64,
        start: Option<Start>,
        before: Option<Before>,
        why: &str,
    ) -> Result<(), Error> {
        if self.state.surface == Surface::Workspace {
            self.home(request)?;
        }
        self.state.request = request;
        self.sessions.start.failed = Some(Failed {
            start,
            before,
            why: why.into(),
            on: self.machine_id.clone(),
        });
        self.creation_status();
        self.publish()
    }
    /// The server behind a published token, and the pane in front of the
    /// person when that is on the same server.
    fn server_start(&self, token: &str) -> Option<Start> {
        let (machine, scope) = self.background_fleet.server(token).or_else(|| {
            let server = self.state.fleet.as_ref()?.server(token)?;
            let scope = ServerScope {
                server_id: server.id.clone(),
                generation: server.generation.clone()?,
            };
            Some((self.machine_id.clone(), scope))
        })?;
        let beside = self
            .active
            .as_ref()
            .filter(|route| {
                self.state.surface == Surface::Workspace
                    && machine == self.machine_id
                    && route.target.scope == scope
            })
            .and_then(|route| {
                Some(EditorTarget {
                    generation: scope.generation.clone(),
                    workspace_name: route.workspace.clone(),
                    live_session_id: route.target.live.clone(),
                    semantic_pane_id: self.state.selected_pane.clone()?,
                })
            });
        Some(Start {
            beside,
            ..Start::on(machine, scope)
        })
    }
    /// The server with this id as Home's machine runs it now.
    fn online(&self, server_id: &str) -> Option<ServerScope> {
        let group = self.state.fleet.as_ref()?.groups.first()?;
        (group.servers.iter())
            .find(|server| server.id == server_id && server.state == fleet::ServerPhase::Online)
            .and_then(|server| {
                Some(ServerScope {
                    server_id: server.id.clone(),
                    generation: server.generation.clone()?,
                })
            })
    }
    fn start_session(
        &mut self,
        request: u64,
        start: Start,
        before: Option<Before>,
    ) -> Result<(), Error> {
        let workspace = self.state.surface == Surface::Workspace;
        if start.machine != self.machine_id || !self.listed() {
            // Its catalog comes first, and starts the session.
            let (machine, scope) = (start.machine.clone(), start.scope.clone());
            self.start_after_catalog(request, machine, scope)?;
            if self.state.request != request {
                return self.no_server(request, Some(start), before, NO_SERVER);
            }
            return Ok(());
        }
        self.sessions.start = Gate::default();
        if workspace {
            self.navigate()?;
            self.state.panes.clear();
            self.state.selected_session = None;
            self.state.selected_pane = None;
            self.listed_panes.clear();
        } else {
            // Reads give way to a click; anything else ends first.
            match &self.stage {
                Some(Stage::Servers) => {
                    self.worker.cancel();
                    self.stage = None;
                }
                Some(Stage::Machines { change: None }) => {
                    self.cancel_registry();
                    self.stage = None;
                }
                _ => {}
            }
            if self.stage.is_none() {
                self.submitted = false;
            }
        }
        self.state.request = request;
        self.state.status = "Creating session…".into();
        self.sessions.start.waiting = Some((start, before));
        self.start_waiting_session();
        self.creation_status();
        self.republish_kept_agents();
        self.publish()
    }
    /// A name that was typed goes first: the folder of a pane isn't known
    /// while its session is being renamed.
    pub(super) fn start_waiting_session(&mut self) {
        if self.stage.is_none()
            && !self.sessions.renames.busy()
            && let Some((start, before)) = self.sessions.start.waiting.take()
        {
            let gone = (before.as_ref())
                .filter(|before| !before.maybe_made)
                .and_then(|before| before.plan.cwd.clone())
                .filter(|folder| start.sees_gone(folder));
            self.stage = Some(match (gone, before) {
                (Some(folder), _) => Stage::PlanSession(start.at_home(folder)),
                (None, Some(before)) => Stage::Create {
                    start,
                    plan: before.plan,
                    again: before.maybe_made,
                },
                (None, None) => Stage::PlanSession(start),
            });
            self.submitted = false;
        }
    }
    /// The catalog of another machine is in, and a session was asked for
    /// there: on the same server, whatever its generation is by now.
    pub(super) fn start_on_catalog(&mut self, scope: ServerScope) -> Result<(), Error> {
        let scope = self.online(&scope.server_id).unwrap_or(scope);
        let start = Start::on(self.machine_id.clone(), scope);
        self.start_session(self.state.request, start, None)
    }
    pub(super) fn session_planned(&mut self, start: Start, plan: SessionPlan) {
        if let Some(folder) = plan.cwd.clone().filter(|folder| start.sees_gone(folder)) {
            self.stage = Some(Stage::PlanSession(start.at_home(folder)));
            return;
        }
        self.stage = Some(Stage::Create {
            start,
            plan,
            again: false,
        });
    }
    pub(super) fn session_created(
        &mut self,
        mut start: Start,
        plan: SessionPlan,
        again: bool,
        receipt: CreatedSession,
    ) -> Result<(), Error> {
        if receipt.name_was_taken() && !again {
            // It gave another session, and made none.
            start.refused.push(plan.name);
            if start.refused.len() < TRIES {
                self.stage = Some(Stage::PlanSession(start));
                return Ok(());
            }
            let why = "Couldn't find a free name for the session.";
            return self.session_not_started(start, None, why.into(), Then::Read);
        }
        let Some(live) = receipt.live_session_id else {
            let before = Before {
                plan,
                maybe_made: true,
            };
            return self.session_not_started(start, Some(before), NOT_FOUND.into(), Then::Read);
        };
        let key = uuid::Uuid::new_v4().to_string();
        let scope = start.scope;
        self.sessions.start.said = start.left.map(|folder| {
            let name = folder.rsplit('/').find(|part| !part.is_empty());
            SessionNotice {
                request: self.state.request,
                text: format!(
                    "Couldn't start in “{}”. The session is in the home folder.",
                    name.unwrap_or("/")
                ),
            }
        });
        self.targets.insert(key.clone(), Target { scope, live });
        self.state.sessions.push(Choice {
            id: key.clone(),
            label: plan.name,
            pane_count: Some(1),
            window_id: None,
            browser_icon: None,
            display_name_source: None,
            window_label: None,
            largest_window: None,
        });
        self.creation_status();
        self.open(self.state.request, key, None)
    }
    pub(super) fn session_failed(&mut self, stage: Stage, error: DaemonError) -> Result<(), Error> {
        eprintln!("tmux-ide: creating a session failed: {error}");
        let stage = match self.folder_refused(stage, &error) {
            Ok(start) => {
                self.stage = Some(Stage::PlanSession(start));
                return Ok(());
            }
            Err(stage) => *stage,
        };
        // A second try that fails says nothing about the first.
        let (start, before) = match stage {
            Stage::PlanSession(start) => (start, None),
            Stage::Create { start, plan, again } => {
                let maybe_made = again || matches!(error, DaemonError::ActionUncertain { .. });
                (start, Some(Before { plan, maybe_made }))
            }
            _ => return Ok(()),
        };
        const FAILED: &str = "Couldn't create the session.";
        let far = (self.machine_id != "local").then_some(self.machine_label.as_str());
        let not_said = not_said(far);
        let (before, why, then) = match error {
            DaemonError::ActionUncertain { source, .. } => match *source {
                // A daemon also says this when its server changed after it
                // had made the session.
                DaemonError::ServerChanged | DaemonError::RequestStatus(404 | 409) => {
                    (before, MAYBE_MADE, Then::Read)
                }
                // An error can follow a session that was made (#1256). An
                // answer that can't be read says there is one, but not which.
                DaemonError::RequestStatus(_)
                | DaemonError::FolderUnavailable
                | DaemonError::ResourceFormat => (before, &*not_said, Then::Read),
                source => (
                    before,
                    "The connection dropped. The session may have been created.",
                    Then::Reconnect(source),
                ),
            },
            DaemonError::ServerChanged => (before, NO_SERVER, Then::Read),
            DaemonError::RequestStatus(_) | DaemonError::ResourceFormat => {
                (before, FAILED, Then::Stay)
            }
            error => (before, FAILED, Then::Reconnect(error)),
        };
        self.session_not_started(start, before, why.into(), then)
    }
    /// The daemon said that it can't use the folder, and that this request made
    /// nothing. The home folder is there in any case. No other error says
    /// either (#1256).
    fn folder_refused(&self, stage: Stage, error: &DaemonError) -> Result<Start, Box<Stage>> {
        let refused = matches!(error, DaemonError::ActionUncertain { source, .. }
            if matches!(**source, DaemonError::FolderUnavailable));
        match stage {
            Stage::Create {
                start,
                plan: SessionPlan {
                    cwd: Some(folder), ..
                },
                ..
            } if refused => Ok(start.at_home(folder)),
            stage => Err(Box::new(stage)),
        }
    }
    /// Home says why, with "Try again".
    fn session_not_started(
        &mut self,
        start: Start,
        before: Option<Before>,
        why: String,
        then: Then,
    ) -> Result<(), Error> {
        self.sessions.start.failed = Some(Failed {
            start: Some(start),
            before,
            why,
            on: self.machine_id.clone(),
        });
        if self.state.surface == Surface::Workspace {
            self.state = State {
                request: self.state.request,
                home_phase: HomePhase::Live,
                fleet: self.state.fleet.take(),
                sessions: std::mem::take(&mut self.state.sessions),
                session_catalog_complete: true,
                ..State::default()
            };
        }
        self.state.status = self.listed_status().into();
        self.creation_status();
        match then {
            Then::Stay => self.publish(),
            Then::Read => self.home_try_again(),
            Then::Reconnect(error) => self.home_catalog_failed(error),
        }
    }
    /// The link ends with a click under way. One that was sent may have made
    /// its session, so it can be asked about again.
    pub(super) fn cancel_new_session(&mut self) {
        self.sessions.start.waiting = None;
        if let Some(Stage::Create { start, plan, again }) = &self.stage
            && (self.submitted || *again)
        {
            self.sessions.start.failed = Some(Failed {
                start: Some(start.clone()),
                before: Some(Before {
                    plan: plan.clone(),
                    maybe_made: true,
                }),
                why: "Creating a session was interrupted. It may have been created.".into(),
                on: self.machine_id.clone(),
            });
        }
    }
    /// A list arrived. A session whose answer was lost may be in it: then
    /// there is nothing to try again. The service may be another one by now,
    /// on the same tmux.
    pub(super) fn new_session_listed(
        &mut self,
        sessions: &[herdr_client::tmux_daemon::FleetCatalogSessions],
    ) {
        let made = self.sessions.start.failed.as_ref().is_some_and(|failed| {
            let (Some(start), Some(before)) = (&failed.start, &failed.before) else {
                return false;
            };
            if !before.maybe_made {
                return false;
            }
            sessions
                .iter()
                .filter(|group| {
                    start.machine == self.machine_id
                        && group.scope.server_id == start.scope.server_id
                })
                .flat_map(|group| &group.sessions)
                .any(|session| session.plain_name() == before.plan.name)
        });
        if made {
            self.sessions.start.failed = None;
        }
    }
    /// What Home says about creating a session, for the next publication.
    pub(super) fn creation_status(&mut self) {
        let start = &self.sessions.start;
        let under_way = start.waiting.is_some() || self.starting_session();
        let error = (start.failed.as_ref())
            .filter(|failed| failed.on == self.machine_id)
            .map(|failed| failed.why.clone());
        let phase = match (under_way, &error) {
            (true, _) => Some(CreatePhase::Pending),
            (false, Some(_)) => Some(CreatePhase::Failed),
            (false, None) => (self.state.selected_server.is_some()).then_some(CreatePhase::Idle),
        };
        let revision = self
            .state
            .create_session
            .as_ref()
            .map_or(0, |s| s.revision + 1);
        self.state.create_session = phase.map(|phase| CreateSession {
            phase,
            error: error.filter(|_| !under_way),
            revision,
        });
    }
}
/// A request that is on its way to the daemon.
#[cfg(test)]
pub(super) fn sent_for_test(scope: ServerScope) -> Stage {
    let start = Start::on("local".into(), scope);
    let plan = SessionPlan {
        operation_id: uuid::Uuid::new_v4(),
        name: "calm-falcon".into(),
        cwd: None,
    };
    Stage::Create {
        start,
        plan,
        again: false,
    }
}
#[cfg(test)]
impl Gate {
    /// The answer to a request was lost: it can only be sent again as it was.
    pub(super) fn may_have_made_one(&self) -> bool {
        self.failed
            .as_ref()
            .is_some_and(|f| f.before.as_ref().is_some_and(|b| b.maybe_made))
    }
}
#[cfg(test)]
#[path = "browser_native_local_new_session_tests.rs"]
mod tests;
