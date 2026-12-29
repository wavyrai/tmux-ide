//! The first session on another machine that runs no tmux server (#1095).
//!
//! It is made by a person's click, in the window in front, on the machine Home
//! shows, while its daemon answers. The offer is worked out anew for every
//! publication, so it ends with any of these. A click sends one request. When
//! its answer is lost, "Try again" sends the same one, and the daemon answers
//! with the session it already made.
use super::*;
use crate::tmux_snapshot::browser::remote_session::{Next, RemoteSession};
use herdr_client::tmux_daemon::{
    CatalogIdentity, CreatedSession, Error as DaemonError, FleetCatalog, RemoteSessionRequest,
};

#[derive(Default)]
pub(super) struct Gate {
    /// The one click that is good now.
    action: Option<String>,
    /// A click that waits until the loop is free, at this request; `true` for
    /// the last one again.
    clicked: Option<(u64, bool)>,
    notice: Option<String>,
    /// Sent, and its answer never came.
    lost: Option<RemoteSessionRequest>,
    /// Created and not in the list yet: its daemon and its live session id.
    awaited: Option<(CatalogIdentity, String)>,
}
/// The first try may have made the session: this one says nothing about it.
fn not_sent_again(machine: &str) -> String {
    format!("Couldn't try again on {machine}. The session may have been created.")
}
impl Local {
    /// The machine Home shows takes a click now.
    fn remote_ready(&self) -> bool {
        // Reads give way to a click. Anything else ends first.
        self.remote_answers()
            && matches!(
                self.stage,
                None | Some(Stage::Servers | Stage::Machines { change: None })
            )
    }
    fn remote_answers(&self) -> bool {
        self.machine_id != "local"
            && self.foreground
            && self.state.surface == Surface::Home
            && self.state.home_phase == HomePhase::Live
            && self.background_fleet.allows_current()
            && self.uncertain_create.is_none()
            && self.recovery.is_none()
            && !self.home.active()
            && self.home.fault().is_none()
    }
    fn remote_without_server(&self) -> bool {
        (self.state.fleet.as_ref())
            .and_then(|fleet| fleet.groups.first())
            .is_some_and(|group| {
                group.id == self.machine_id
                    && group.state == fleet::Phase::Ready
                    && !(group.servers.iter())
                        .any(|server| server.state == fleet::ServerPhase::Online)
            })
    }
    pub(super) fn remote_session(&mut self) -> Option<RemoteSession> {
        if self.machine_id == "local" || self.state.surface != Surface::Home {
            // Another session was opened: the last click is over.
            self.local_creation.remote = Gate::default();
            return None;
        }
        let ready = self.remote_ready();
        let empty = self.remote_without_server();
        let gate = &mut self.local_creation.remote;
        let again = gate.lost.is_some();
        let waits = gate.clicked.is_some();
        let next = if ready && !waits && gate.awaited.is_none() && (again || empty) {
            let action = (gate.action)
                .get_or_insert_with(|| uuid::Uuid::new_v4().to_string())
                .clone();
            Some(if again {
                Next::Again { action }
            } else {
                Next::New { action }
            })
        } else {
            gate.action = None;
            None
        };
        let busy = waits
            || matches!(
                self.stage,
                Some(Stage::RemoteCreate(_) | Stage::RemoteCatalog { .. })
            );
        let notice = if busy {
            Some(format!("Creating a session on {}…", self.machine_label))
        } else {
            gate.notice.clone()
        };
        (next.is_some() || notice.is_some()).then(|| RemoteSession {
            machine: self.machine_label.clone(),
            busy,
            notice,
            next,
        })
    }
    /// The window came to the front or left it. A click that was not sent yet
    /// is not sent from the background; one that was goes on.
    pub(super) fn remote_session_presence(&mut self, was: bool) -> Result<(), Error> {
        if self.machine_id == "local" || was == self.foreground {
            return Ok(());
        }
        if !self.foreground
            && !self.submitted
            && let Some(Stage::RemoteCreate(request)) = &self.stage
        {
            if request.again {
                let gate = &mut self.local_creation.remote;
                gate.lost = Some(request.clone());
                gate.notice = Some(not_sent_again(&self.machine_label));
            }
            self.stage = None;
            self.state.status = self.listed_status().into();
        }
        if self.state.surface == Surface::Home && self.state.home_phase == HomePhase::Live {
            return self.publish();
        }
        Ok(())
    }
    /// `resend` sends the last request again.
    pub(super) fn create_remote_session(
        &mut self,
        request: u64,
        action: String,
        resend: bool,
    ) -> Result<(), Error> {
        if request != self.state.request {
            return Ok(());
        }
        // The window waits for an answer, also when nothing comes of it.
        if !self.remote_answers() || self.local_creation.remote.action.as_ref() != Some(&action) {
            return self.publish();
        }
        if !self.remote_ready() {
            self.local_creation.remote.clicked = Some((request, resend));
            return self.publish();
        }
        self.start_remote_session(resend)
    }
    pub(super) fn remote_click_tick(&mut self) -> Result<(), Error> {
        let Some((request, resend)) = self.local_creation.remote.clicked.take() else {
            return Ok(());
        };
        if request == self.state.request && self.remote_ready() {
            return self.start_remote_session(resend);
        }
        self.publish()
    }
    fn start_remote_session(&mut self, resend: bool) -> Result<(), Error> {
        let gate = &mut self.local_creation.remote;
        let send = match (resend, &gate.lost) {
            (true, Some(lost)) => RemoteSessionRequest {
                again: true,
                ..lost.clone()
            },
            (false, None) => {
                let Some(daemon) = self.catalog_identity.clone() else {
                    return self.publish();
                };
                RemoteSessionRequest {
                    daemon,
                    operation_id: uuid::Uuid::new_v4(),
                    display_name: herdr_client::tmux_daemon::memorable_session_name(),
                    again: false,
                }
            }
            _ => return self.publish(),
        };
        *gate = Gate::default();
        match self.stage {
            Some(Stage::Servers) => self.worker.cancel(),
            Some(_) => self.cancel_registry(),
            None => {}
        }
        self.stage = Some(Stage::RemoteCreate(send));
        self.submitted = false;
        self.state.status = format!("Creating a session on {}…", self.machine_label);
        self.publish()
    }
    pub(super) fn remote_session_created(
        &mut self,
        daemon: CatalogIdentity,
        receipt: CreatedSession,
    ) -> Result<(), Error> {
        self.stage = Some(Stage::RemoteCatalog { daemon, receipt });
        self.state.status = "Finding created session".into();
        self.publish()
    }
    pub(super) fn remote_session_failed(
        &mut self,
        stage: Stage,
        error: DaemonError,
    ) -> Result<(), Error> {
        eprintln!("tmux-ide: creating a session on another machine failed: {error}");
        let machine = self.machine_label.clone();
        let request = match stage {
            Stage::RemoteCreate(request) => request,
            Stage::RemoteCatalog { daemon, receipt } => {
                self.remote_unlisted(daemon, &receipt);
                return self.home_catalog_failed(error);
            }
            _ => return Ok(()),
        };
        let gate = &mut self.local_creation.remote;
        let (notice, dropped) = match error {
            DaemonError::ActionUncertain { source, .. } => {
                gate.lost = Some(request);
                match *source {
                    // The daemon answered, but not whether there is a session.
                    DaemonError::RequestStatus(_)
                    | DaemonError::ResourceFormat
                    | DaemonError::ServerChanged => (
                        format!("{machine} did not say whether the session was created."),
                        None,
                    ),
                    source => (
                        format!(
                            "The connection to {machine} dropped. The session may have been created."
                        ),
                        Some(source),
                    ),
                }
            }
            DaemonError::ServerChanged => (
                format!("Someone started tmux on {machine} first. No session was created."),
                None,
            ),
            DaemonError::ActionUnknown => (
                format!(
                    "Tmux IDE on {machine} is too old to create this session. Update it there, then try again."
                ),
                None,
            ),
            DaemonError::ActionRefused(reason) if reason.trim().is_empty() => {
                (format!("Couldn't create the session on {machine}."), None)
            }
            DaemonError::ActionRefused(reason) => (
                format!("Couldn't create the session on {machine}: {reason}"),
                None,
            ),
            DaemonError::ActionInput => {
                (format!("Couldn't create the session on {machine}."), None)
            }
            // Before anything was sent.
            error => {
                let notice = if request.again {
                    gate.lost = Some(request);
                    not_sent_again(&machine)
                } else {
                    format!("Couldn't create the session on {machine}.")
                };
                (notice, Some(error))
            }
        };
        gate.notice = Some(notice);
        match dropped {
            Some(error) => self.home_catalog_failed(error),
            // The list says what runs there now.
            None => self.home_try_again(),
        }
    }
    fn remote_unlisted(&mut self, daemon: CatalogIdentity, receipt: &CreatedSession) {
        let gate = &mut self.local_creation.remote;
        gate.awaited = receipt.live_session_id.clone().map(|live| (daemon, live));
        gate.notice = (gate.awaited.is_some()).then(|| local_creation::NOT_LISTED.into());
    }
    /// A person asked for a fresh list: nothing waits for a session that may
    /// have ended before it was ever listed.
    pub(super) fn remote_session_refresh(&mut self) {
        let gate = &mut self.local_creation.remote;
        if gate.lost.is_none() {
            *gate = Gate::default();
        }
    }
    pub(super) fn remote_session_listed(
        &mut self,
        daemon: CatalogIdentity,
        receipt: CreatedSession,
        snapshot: FleetCatalog,
    ) -> Result<(), Error> {
        self.remote_unlisted(daemon, &receipt);
        self.home_recovered();
        self.receive_catalog(snapshot, false)
    }
    /// The link ends with a click under way: it may have made its session.
    pub(super) fn cancel_remote_session(&mut self) {
        match self.stage.take() {
            Some(Stage::RemoteCreate(request)) if self.submitted || request.again => {
                let gate = &mut self.local_creation.remote;
                gate.lost = Some(request);
                gate.notice = Some(format!(
                    "Creating the session on {} was interrupted. It may have been created.",
                    self.machine_label
                ));
            }
            Some(Stage::RemoteCatalog { daemon, receipt }) => {
                self.remote_unlisted(daemon, &receipt);
            }
            stage => self.stage = stage,
        }
    }
    /// A list of the machine Home shows arrived; true when it opened the
    /// session that the last click made.
    pub(super) fn remote_session_catalog(&mut self) -> Result<bool, Error> {
        if self.machine_id == "local" {
            return Ok(false);
        }
        let gate = &mut self.local_creation.remote;
        let asked = (gate.lost.as_ref().map(|request| &request.daemon))
            .or(gate.awaited.as_ref().map(|(daemon, _)| daemon));
        if asked.is_some() && asked != self.catalog_identity.as_ref() {
            // It remembers no request from before its restart.
            *gate = Gate {
                notice: Some(format!(
                    "{} restarted. Check its list before you create another session.",
                    self.machine_label
                )),
                ..Gate::default()
            };
            return Ok(false);
        }
        let Some((_, live)) = &gate.awaited else {
            return Ok(false);
        };
        let Some(token) = (self.targets.iter())
            .find(|(_, target)| &target.live == live)
            .map(|(token, _)| token.clone())
        else {
            return Ok(false);
        };
        *gate = Gate::default();
        if !self.foreground {
            return Ok(false);
        }
        self.open(self.state.request, token, None)?;
        Ok(true)
    }
}
#[cfg(test)]
#[path = "browser_native_local_remote_first_tests.rs"]
mod tests;
