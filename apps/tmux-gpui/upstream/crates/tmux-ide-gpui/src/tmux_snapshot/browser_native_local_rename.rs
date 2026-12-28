//! Renaming a session where its name stands (#1156), on any machine that
//! answers. The name goes to tmux, and every place that shows it changes when
//! the daemon says it did.
use super::*;
use crate::tmux_snapshot::browser::{RenamePhase, SessionRename};
use herdr_client::tmux_daemon::Error as DaemonError;

#[derive(Default)]
pub(super) struct Gate {
    running: Option<Running>,
    outcome: Option<SessionRename>,
}
struct Running {
    worker: CatalogWorker,
    machine: String,
    target: Target,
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

impl Local {
    /// `id` is the session's key in the published fleet.
    pub(super) fn rename_session(&mut self, id: String, name: String) -> Result<(), Error> {
        if self.sessions.renames.busy() {
            return Ok(());
        }
        let started = match self.renamed_session(&id) {
            Some((machine, target, source)) => {
                let mut worker = CatalogWorker::spawn_source(source)?;
                worker.submit(CatalogAction::RenameSession {
                    scope: target.scope.clone(),
                    live_session_id: target.live.clone(),
                    name: name.clone(),
                })?;
                self.sessions.renames.running = Some(Running {
                    worker,
                    machine,
                    target,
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
    pub(super) fn rename_tick(&mut self) -> Result<(), Error> {
        let Some(running) = &mut self.sessions.renames.running else {
            return Ok(());
        };
        let Some(answer) = running.worker.poll()? else {
            return Ok(());
        };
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
            Err(error) => {
                eprintln!("tmux-ide: renaming a session failed: {error}");
                RenamePhase::Failed(
                    match error {
                        DaemonError::ServerChanged => GONE,
                        DaemonError::ActionInput => "Use another name.",
                        DaemonError::RequestStatus(_) => "Couldn't rename it. Is the name taken?",
                        _ => "The connection dropped. The name may have changed.",
                    }
                    .into(),
                )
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
