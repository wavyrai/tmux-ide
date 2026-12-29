//! Default-local creation keeps a one-use proof off the wire and never replays it.
//!
//! With no tmux server online, the window in front asks the daemon whether a
//! first session may be created. The question only reads; the session itself
//! is created by a person's click, in the window in front. A window in the
//! background asks nothing: its Home is live and empty, and asks once the
//! window is in front (#1081). A question that failed is asked again.
use super::*;
use herdr_client::{
    backoff,
    tmux_daemon::{
        CreatedSession, Error as DaemonError, FleetCatalog, FleetCatalogSessions, LocalSessionProof,
    },
};

const NO_SESSIONS: &str = "No tmux sessions yet";
pub(super) const NOT_LISTED: &str =
    "Your new session is not in the list yet. Tmux IDE keeps looking for it.";
/// The wait after a failed question doubles from the first to the cap.
const RETRY_FIRST: Duration = Duration::from_secs(1);
const RETRY_CAP: Duration = Duration::from_secs(5);
#[derive(Default)]
pub(super) struct Gate {
    pub(super) offer: Option<(String, LocalSessionProof)>,
    /// A click on the offer that waits until the loop is free.
    clicked: Option<(u64, String)>,
    question: Option<Question>,
    /// Questions that failed in a row.
    failures: u32,
    /// A session that was created and is not listed yet: its operation, and
    /// its live session id. Ends the operation's warning once it is listed.
    awaited: Option<(uuid::Uuid, String)>,
    /// The same for another machine, which has no proof and no question.
    pub(super) remote: remote_first::Gate,
}
/// The question waits for its time and for the window to be in front.
struct Question {
    due: Instant,
    /// The last answer said that a server is online: read the list instead.
    list_first: bool,
}
impl Gate {
    fn ask(&mut self, wait: Duration) {
        self.question = Some(Question {
            due: Instant::now() + wait,
            list_first: false,
        });
    }
    fn retry_wait(&self) -> Duration {
        self.failures.checked_sub(1).map_or(Duration::ZERO, |n| {
            backoff::spread(backoff::ceiling(RETRY_FIRST, n, RETRY_CAP))
        })
    }
    /// A server is online: there is nothing to ask.
    pub(super) fn server_online(&mut self) {
        *self = Self {
            awaited: self.awaited.take(),
            remote: std::mem::take(&mut self.remote),
            ..Self::default()
        };
    }
}
impl Local {
    pub(super) fn cancel_local_creation(&mut self) {
        self.local_creation.offer = None;
        self.state.local_session_create = None;
        if self.submitted
            && let Some(Stage::LocalCreate { operation_id, .. }) = &self.stage
        {
            self.uncertain_create = Some(*operation_id);
        }
        if let Some(Stage::LocalCatalog { receipt, .. }) = &self.stage {
            let receipt = receipt.clone();
            self.created_unlisted(&receipt);
        }
    }
    /// The daemon created a session, and no list showed it: nothing else is
    /// created until one does.
    fn created_unlisted(&mut self, receipt: &CreatedSession) {
        self.uncertain_create = uuid::Uuid::parse_str(&receipt.operation_id).ok();
        self.local_creation.awaited = self.uncertain_create.zip(receipt.live_session_id.clone());
    }
    /// A person asks for the list after a first session whose answer was lost.
    /// They may create one again: the daemon takes a proof only while no tmux
    /// server runs, so a session that was made after all stops a second one.
    pub(super) fn local_creation_asked_again(&mut self) {
        if self.local_creation.awaited.is_none() {
            self.uncertain_create = None;
        }
    }
    /// A list of this Mac's sessions: the one waited for may be there now.
    pub(super) fn created_listed(&mut self, sessions: &[FleetCatalogSessions]) {
        let Some((operation, live)) = &self.local_creation.awaited else {
            return;
        };
        let listed = sessions
            .iter()
            .flat_map(|group| &group.sessions)
            .filter(|session| &session.live_session_id == live)
            .count();
        if self.machine_id == "local" && listed == 1 {
            if self.uncertain_create == Some(*operation) {
                self.uncertain_create = None;
            }
            self.local_creation.awaited = None;
        }
    }
    /// Back in front, a waiting question is asked at once. The window left
    /// the front: the offer and a question under way end, and
    /// Home stays live. A creation that was already sent may have made its
    /// session, so the list is read again.
    pub(super) fn local_creation_presence(&mut self, active: bool) -> Result<(), Error> {
        if active {
            if !self.foreground
                && let Some(question) = &mut self.local_creation.question
            {
                question.due = Instant::now();
            }
            return Ok(());
        }
        let (stage, sent) = match &self.stage {
            Some(Stage::LocalProve) => (true, false),
            Some(Stage::LocalCreate { .. }) => (true, self.submitted),
            Some(Stage::LocalCatalog { .. }) => (true, true),
            _ => (false, false),
        };
        let offered = self.local_creation.offer.is_some();
        self.cancel_local_creation();
        if stage {
            if let Some(worker) = &mut self.registry_worker {
                worker.cancel();
            }
            self.stage = None;
            self.submitted = false;
        }
        if sent {
            return self.unavailable_retrying(
                "Creating the session was interrupted. Tmux IDE is checking your sessions.",
            );
        }
        if stage || offered {
            self.local_creation.ask(Duration::ZERO);
            return self.live_without_servers();
        }
        Ok(())
    }
    /// This Mac's daemon answered, and no tmux server is online.
    pub(super) fn no_local_servers(&mut self) -> Result<(), Error> {
        self.sources.read_catalog_by_clock()?;
        self.local_creation.offer = None;
        self.state.local_session_create = None;
        if !self.foreground || self.local_creation.failures > 0 {
            let wait = self.local_creation.retry_wait();
            self.local_creation.ask(wait);
            return self.live_without_servers();
        }
        self.local_creation.question = None;
        self.stage = Some(Stage::LocalProve);
        if self.home_live() {
            return self.live_without_servers();
        }
        self.state.home_phase = HomePhase::Loading;
        self.state.status = "Checking local session creation".into();
        self.publish()
    }
    /// What a live Home says about the list it shows.
    pub(super) fn listed_status(&self) -> &'static str {
        let mut servers = (self.state.fleet.iter())
            .flat_map(|fleet| &fleet.groups)
            .flat_map(|group| &group.servers);
        if !servers.any(|server| server.state == fleet::ServerPhase::Online) {
            NO_SESSIONS
        } else {
            "Sessions ready"
        }
    }
    fn home_live(&self) -> bool {
        self.state.surface == Surface::Home && self.state.home_phase == HomePhase::Live
    }
    /// The words of an empty list without an offer. A Home that reconnects,
    /// or stopped on a fault, keeps its own.
    fn without_servers_status(&mut self) -> String {
        if self.home.active() || self.home.fault().is_some() {
            std::mem::take(&mut self.state.status)
        } else {
            NO_SESSIONS.into()
        }
    }
    /// Home shows its empty list, with nothing offered.
    fn live_without_servers(&mut self) -> Result<(), Error> {
        let entered = !self.home_live();
        let status = self.without_servers_status();
        self.state = State {
            request: self.state.request,
            fleet: self.state.fleet.take(),
            home_phase: HomePhase::Live,
            session_catalog_complete: true,
            // Why the last click made nothing.
            create_session: (self.state.create_session.take())
                .filter(|create| create.phase == CreatePhase::Failed),
            status,
            ..State::default()
        };
        self.publish()?;
        if entered {
            self.read_registry();
        }
        Ok(())
    }
    /// The question may be asked now: Home is live and in front. Also while
    /// it reconnects, since the question finds out itself whether the daemon
    /// answers.
    fn may_ask(&self) -> bool {
        self.foreground
            && self.machine_id == "local"
            && self.home_live()
            && self.uncertain_create.is_none()
            && self.recovery.is_none()
            && self.home.fault().is_none()
    }
    pub(super) fn local_question_wait(&self) -> Option<Duration> {
        let question = self.local_creation.question.as_ref()?;
        self.may_ask()
            .then(|| question.due.saturating_duration_since(Instant::now()))
    }
    /// Asks when it is time, and publishes nothing until the answer.
    pub(super) fn local_question_tick(&mut self) {
        if self.stage.is_none()
            && self.local_question_wait() == Some(Duration::ZERO)
            && let Some(question) = self.local_creation.question.take()
        {
            self.stage = Some(if question.list_first {
                Stage::Servers
            } else {
                Stage::LocalProve
            });
            self.submitted = false;
        }
    }
    /// The question failed: Home is live without an offer, and asks again. A
    /// daemon that did not answer is reconnected as for a live Home.
    fn local_question_failed(&mut self, error: DaemonError) -> Result<(), Error> {
        eprintln!("tmux-ide: asking for a first session failed: {error}");
        let gate = &mut self.local_creation;
        gate.failures = gate.failures.saturating_add(1);
        let wait = gate.retry_wait();
        gate.ask(wait);
        if let Some(worker) = &mut self.registry_worker {
            worker.reset();
        }
        self.live_without_servers()?;
        if matches!(error, DaemonError::ServerChanged) {
            self.local_creation.question = Some(Question {
                due: Instant::now(),
                list_first: true,
            });
            return Ok(());
        }
        if self.home.active() {
            // Home reconnects already.
            return Ok(());
        }
        self.home_catalog_failed(error)
    }
    /// The saved machines could not be read, so the proof's daemon is in
    /// doubt: the offer ends, and the question is asked again.
    pub(super) fn local_offer_doubted(&mut self) {
        if self.local_creation.offer.is_none() {
            return;
        }
        self.cancel_local_creation();
        self.local_creation.failures = self.local_creation.failures.saturating_add(1);
        let wait = self.local_creation.retry_wait();
        self.local_creation.ask(wait);
        self.state.status = self.without_servers_status();
    }
    pub(super) fn local_creation_proved(&mut self, proof: LocalSessionProof) -> Result<(), Error> {
        if self.machine_id != "local"
            || self.state.surface != Surface::Home
            || self.uncertain_create.is_some()
        {
            return Ok(());
        }
        if !self.foreground {
            self.local_creation.ask(Duration::ZERO);
            return self.live_without_servers();
        }
        let entered = !self.home_live();
        self.local_creation.question = None;
        self.local_creation.failures = 0;
        let action = uuid::Uuid::new_v4().to_string();
        self.local_creation.offer = Some((action.clone(), proof));
        self.state.local_session_create = Some(local_session::Capability { action });
        self.state.local_setup = None;
        self.state.selected_server = None;
        self.state.sessions.clear();
        self.state.panes.clear();
        self.state.home_phase = HomePhase::Live;
        self.state.session_catalog_complete = true;
        self.state.status = "Create a local session to begin".into();
        self.publish()?;
        if entered {
            self.read_registry();
        }
        Ok(())
    }
    pub(super) fn create_local_session(
        &mut self,
        request: u64,
        action: String,
    ) -> Result<(), Error> {
        if request != self.state.request {
            return Ok(());
        }
        if !self.foreground
            || self.machine_id != "local"
            || self.state.surface != Surface::Home
            || self.state.home_phase != HomePhase::Live
            || self.uncertain_create.is_some()
            || self
                .local_creation
                .offer
                .as_ref()
                .is_none_or(|(token, _)| token != &action)
        {
            return self.first_click_refused();
        }
        if !matches!(self.stage, None | Some(Stage::Machines { change: None })) {
            self.local_creation.clicked = Some((request, action));
            return Ok(());
        }
        // A read-only registry refresh must not swallow a valid foreground click.
        if matches!(self.stage, Some(Stage::Machines { change: None })) {
            self.cancel_registry();
            self.stage = None;
            self.submitted = false;
        }
        let Some((_, proof)) = self.local_creation.offer.take() else {
            return Ok(());
        };
        self.state.local_session_create = None;
        self.state.create_session = None;
        self.state.home_phase = HomePhase::Loading;
        self.state.status = "Creating session…".into();
        self.stage = Some(Stage::LocalCreate {
            proof,
            operation_id: uuid::Uuid::new_v4(),
            name: herdr_client::tmux_daemon::memorable_session_name(),
        });
        self.publish()
    }
    /// Nothing comes of the click. The window waits for an answer to the offer
    /// it took, so what still holds is offered anew.
    fn first_click_refused(&mut self) -> Result<(), Error> {
        if let Some((token, _)) = &mut self.local_creation.offer {
            *token = uuid::Uuid::new_v4().to_string();
            self.state.local_session_create = Some(local_session::Capability {
                action: token.clone(),
            });
        }
        self.publish()
    }
    /// A click on a first session, here or on another machine, that came
    /// while the loop had something else to do.
    pub(super) fn first_click_tick(&mut self) -> Result<(), Error> {
        if self.stage.is_some() {
            return Ok(());
        }
        if let Some((request, action)) = self.local_creation.clicked.take() {
            self.create_local_session(request, action)?;
        }
        self.remote_click_tick()
    }
    pub(super) fn local_creation_failed(
        &mut self,
        stage: Stage,
        error: DaemonError,
    ) -> Result<(), Error> {
        match stage {
            Stage::LocalProve => return self.local_question_failed(error),
            Stage::LocalCreate { operation_id, .. }
                if matches!(error, DaemonError::ActionUncertain { .. }) =>
            {
                self.uncertain_create = Some(operation_id)
            }
            Stage::LocalCatalog { receipt, .. } => {
                self.created_unlisted(&receipt);
                return self.unavailable_retrying(NOT_LISTED);
            }
            _ => {
                // Nothing was made: Home asks again, and offers "Try again".
                self.state.create_session = Some(CreateSession {
                    phase: CreatePhase::Failed,
                    error: Some("Couldn't create the session.".into()),
                    revision: 0,
                });
                return self.local_question_failed(error);
            }
        }
        self.unavailable_retrying(
            "The session may have been created. Tmux IDE is checking your sessions.",
        )
    }
    pub(super) fn local_creation_catalog(
        &mut self,
        receipt: CreatedSession,
        snapshot: FleetCatalog,
    ) -> Result<(), Error> {
        let matches: Vec<_> = snapshot
            .sessions
            .iter()
            .flat_map(|group| {
                group
                    .sessions
                    .iter()
                    .filter(|s| Some(&s.live_session_id) == receipt.live_session_id.as_ref())
                    .map(|s| Target {
                        scope: group.scope.clone(),
                        live: s.live_session_id.clone(),
                    })
            })
            .collect();
        if snapshot.identity.instance_id != receipt.daemon_instance_id || matches.len() != 1 {
            self.created_unlisted(&receipt);
            return self.unavailable_retrying(NOT_LISTED);
        }
        let target = &matches[0];
        if !snapshot.servers.iter().any(
            |server| matches!(server,ServerRegistration::Online {scope,..} if scope==&target.scope),
        ) {
            self.created_unlisted(&receipt);
            return self.unavailable_retrying(NOT_LISTED);
        }
        self.receive_catalog(snapshot, false)?;
        let token = self
            .targets
            .iter()
            .find(|(_, t)| t.scope == target.scope && t.live == target.live)
            .map(|(token, _)| token.clone());
        if let Some(token) = token {
            self.open(self.state.request, token, None)?;
        } else {
            self.created_unlisted(&receipt);
            self.unavailable_retrying(NOT_LISTED)?;
        }
        Ok(())
    }
}
