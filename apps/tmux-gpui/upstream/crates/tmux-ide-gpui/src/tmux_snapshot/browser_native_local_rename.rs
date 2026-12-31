//! Renaming a session where its name stands (#1156), on any machine that
//! answers. The name goes to tmux, and every place that shows it changes when
//! the daemon says it did.
//!
//! Every window of this app lets go of the session first and comes back to
//! it afterwards, as after a dropped connection. A daemon sees a session that
//! is renamed while a window has it open as two sessions with the same
//! windows, and ends itself when that window then goes Home or loses the
//! focus (2.9.33).
use super::*;
use crate::tmux_snapshot::browser::{RenamePhase, SessionRename};
use herdr_client::tmux_daemon::Error as DaemonError;

#[derive(Default)]
pub(super) struct Gate {
    running: Option<Running>,
    outcome: Option<SessionRename>,
}
struct Running {
    /// `None` until this window has let go of the session.
    worker: Option<CatalogWorker>,
    /// The daemon is asked whether it renames a session that is open
    /// elsewhere. Until it says so every window keeps its stream.
    asking: bool,
    source: CatalogSource,
    name: String,
    machine: String,
    target: Target,
    hold: Option<session_let_go::Hold>,
}
impl Gate {
    pub(super) fn busy(&self) -> bool {
        self.running.is_some()
    }
    pub(super) fn publication(&self) -> Option<SessionRename> {
        self.outcome.clone()
    }
}
const GONE: &str = "This session isn't there any more.";
const OTHER_WINDOW: &str = "Another window is renaming it.";
/// What a person reads when the daemon didn't say that it is done.
fn not_renamed(error: &DaemonError) -> &'static str {
    match error {
        DaemonError::ServerChanged => GONE,
        DaemonError::ActionInput => "Use another name.",
        DaemonError::OpenElsewhere => crate::tmux_snapshot::session_edit::OPEN_ELSEWHERE,
        // It is busy, or the session is changing.
        DaemonError::RequestStatus(409) => "Try again.",
        DaemonError::RequestStatus(_) => "Couldn't rename it. Is the name taken?",
        DaemonError::ActionUncertain { .. } => {
            "tmux-ide couldn't read the answer. The name may have changed."
        }
        _ => "The connection dropped. The name may have changed.",
    }
}

impl Local {
    /// `id` is the session's key in the published fleet.
    pub(super) fn rename_session(
        &mut self,
        id: String,
        name: String,
        elsewhere: bool,
    ) -> Result<(), Error> {
        if self.sessions.renames.busy() {
            return Ok(());
        }
        let found = self.renamed_session(&id);
        let started = match found {
            Some((_, target, _)) if Self::renaming(&target) => {
                RenamePhase::Failed(OTHER_WINDOW.into())
            }
            Some((machine, target, source)) => {
                let mut worker = None;
                let mut hold = None;
                if elsewhere {
                    let mut asked = CatalogWorker::spawn_source(source.clone())?;
                    asked.submit(CatalogAction::RenamesWhileOpen {
                        scope: target.scope.clone(),
                    })?;
                    worker = Some(asked);
                } else {
                    hold = session_let_go::hold(&target.scope, &target.live);
                }
                self.sessions.renames.running = Some(Running {
                    worker,
                    asking: elsewhere,
                    source,
                    name: name.clone(),
                    machine,
                    target,
                    hold,
                });
                RenamePhase::Pending
            }
            None => RenamePhase::Failed(GONE.into()),
        };
        self.sessions.renames.outcome = Some(SessionRename {
            id,
            name,
            phase: started,
        });
        self.publish()
    }
    fn renamed_session(&self, id: &str) -> Option<(String, Target, CatalogSource)> {
        if let Some(identity) = &self.catalog_identity
            && let Some(target) = self.targets.values().find(|target| {
                identity
                    .session_key(&self.machine_id, &target.scope, &target.live, false)
                    .is_ok_and(|key| key == id)
            })
        {
            let source = self.sources.observation_source().ok()?;
            return Some((self.machine_id.clone(), target.clone(), source));
        }
        self.background_fleet.session_source(id)
    }
    /// Whether a window of this app is renaming `target`: nothing opens it
    /// until that is done.
    pub(super) fn renaming(target: &Target) -> bool {
        session_let_go::held(&target.scope, &target.live)
    }
    /// Ends this window's streams of a session that is being renamed, here or
    /// in another window, and keeps its picture.
    pub(super) fn let_go_tick(&mut self) -> Result<(), Error> {
        if self.park.target().is_some_and(Self::renaming) {
            self.close_parked()?;
        }
        if (self.active.as_ref()).is_some_and(|route| Self::renaming(&route.target)) {
            self.reconnect_start()?;
        }
        Ok(())
    }
    pub(super) fn rename_tick(&mut self) -> Result<(), Error> {
        let Some(running) = &mut self.sessions.renames.running else {
            return Ok(());
        };
        let Some(worker) = &mut running.worker else {
            let target = running.target.clone();
            // An open or a lease under way comes first.
            let opening = self.stage.as_ref().and_then(Stage::session);
            if self.submitted && opening.is_some_and(Self::renaming) {
                return Ok(());
            }
            self.let_go_tick()?;
            if let Some(running) = &mut self.sessions.renames.running {
                let mut worker = CatalogWorker::spawn_source(running.source.clone())?;
                worker.submit(CatalogAction::RenameSession {
                    scope: target.scope,
                    live_session_id: target.live,
                    name: running.name.clone(),
                })?;
                running.worker = Some(worker);
            }
            return Ok(());
        };
        let Some(mut answer) = worker.poll()? else {
            return Ok(());
        };
        let mut taken = false;
        if running.asking {
            answer = match answer {
                Ok(CatalogResult::RenamesWhileOpen(true)) => {
                    let target = &running.target;
                    running.hold = session_let_go::hold(&target.scope, &target.live);
                    if running.hold.is_some() {
                        running.asking = false;
                        running.worker = None;
                        return Ok(());
                    }
                    taken = true;
                    Err(DaemonError::OpenElsewhere)
                }
                Ok(_) => Err(DaemonError::OpenElsewhere),
                Err(error) => Err(error),
            };
        }
        let Some(Running {
            machine, target, ..
        }) = self.sessions.renames.running.take()
        else {
            return Ok(());
        };
        let Some(mut outcome) = self.sessions.renames.outcome.take() else {
            return Ok(());
        };
        outcome.phase = match answer {
            Ok(_) => {
                self.show_renamed(&machine, &target, &outcome.id, &outcome.name);
                RenamePhase::Done
            }
            Err(_) if taken => RenamePhase::Failed(OTHER_WINDOW.into()),
            Err(error) => {
                eprintln!("tmux-ide: renaming a session failed: {error}");
                RenamePhase::Failed(not_renamed(&error).into())
            }
        };
        self.sessions.renames.outcome = Some(outcome);
        self.publish()
    }
    /// The next catalog says the same; until it is in, nothing shows the old
    /// name beside the new one.
    fn show_renamed(&mut self, machine: &str, target: &Target, id: &str, name: &str) {
        self.background_fleet.renamed(machine, target, name);
        self.navigation.tabs.renamed(id, name);
        self.agents.renamed(machine, target, name);
        if machine != self.machine_id {
            return;
        }
        self.sessions
            .tmux_names
            .insert(target.live.clone(), name.to_owned());
        for session in (self.state.fleet.iter_mut())
            .flat_map(|fleet| &mut fleet.groups)
            .flat_map(|group| &mut group.sessions)
        {
            if session.id == id {
                name.clone_into(&mut session.name);
            }
        }
        for choice in &mut self.state.sessions {
            let same = (self.targets.get(&choice.id))
                .is_some_and(|t| t.scope == target.scope && t.live == target.live);
            if same {
                name.clone_into(&mut choice.label);
            }
        }
    }
}
#[cfg(test)]
#[path = "browser_native_local_rename_tests.rs"]
mod tests;
