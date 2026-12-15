//! Borrow authenticated background routes; selection re-enters the fresh registry
//! and catalog continuation rather than promoting a metadata connection.
use super::*;
use herdr_client::tmux_daemon::{AgentSelection, PushedAgents};
pub(in super::super) struct AgentRoute<'a> {
    pub machine: &'a str,
    pub label: &'a str,
    pub incarnation: uuid::Uuid,
    pub catalog: Option<&'a FleetCatalog>,
    pub source: Option<CatalogSource>,
    /// Away and being retried: its agent rows stay as last known (card #885).
    pub reconnecting: bool,
}
impl Gate {
    pub(in super::super) fn agent_routes(&self) -> Result<Vec<AgentRoute<'_>>, Error> {
        #[cfg(unix)]
        {
            let registry = self
                .registry
                .as_ref()
                .map(|r| r.lock())
                .transpose()
                .map_err(|_| Error::Invalid("fleet owner closed"))?;
            Ok(self
                .labels
                .iter()
                .map(|(machine, (label, incarnation))| {
                    let catalog = self.catalogs.get(machine);
                    let source = if self.agent_group(machine) != Some(true)
                        || self.conflict
                        || self.failed.contains(machine)
                        || self.disconnected.contains(machine)
                    {
                        None
                    } else {
                        registry.as_ref().and_then(|registry| {
                            catalog.and_then(|catalog| {
                                registry.agent_observation_source(
                                    machine,
                                    *incarnation,
                                    &catalog.identity,
                                )
                            })
                        })
                    };
                    AgentRoute {
                        machine,
                        label,
                        incarnation: *incarnation,
                        catalog,
                        source,
                        reconnecting: self.recovery.away(machine).is_some()
                            && !self.disconnected.contains(machine)
                            && !self.conflict,
                    }
                })
                .collect())
        }
        #[cfg(not(unix))]
        {
            Ok(Vec::new())
        }
    }
}
impl Gate {
    /// The machines whose daemons push agent changes now: `selected` when its
    /// own lane does (`selected_push`), and each saved machine whose catalog
    /// lane in the fleet pool does. And whether any of those lanes sent a
    /// notice since the last call (card #876).
    pub(in super::super) fn agent_push(
        &self,
        selected: &str,
        selected_push: bool,
    ) -> Result<(BTreeSet<String>, bool), Error> {
        let mut pushing = BTreeSet::new();
        if selected_push {
            pushing.insert(selected.to_owned());
        }
        let mut notified = false;
        #[cfg(unix)]
        if let Some(registry) = &self.registry {
            let mut registry = registry
                .lock()
                .map_err(|_| Error::Invalid("fleet owner closed"))?;
            for (machine, (_, incarnation)) in &self.labels {
                if machine == selected {
                    continue;
                }
                let (push, notice) = registry.agent_push(machine, *incarnation);
                if push {
                    pushing.insert(machine.clone());
                }
                notified |= notice;
            }
        }
        Ok((pushing, notified))
    }
}
impl Gate {
    /// The agent rows each saved machine's lane pushed since the last call
    /// (card #979), with the machine and the catalog identity they belong to.
    pub(in super::super) fn agent_changes(
        &self,
    ) -> Result<Vec<(String, CatalogIdentity, PushedAgents)>, Error> {
        let mut changes = Vec::new();
        #[cfg(unix)]
        if let Some(registry) = &self.registry {
            let mut registry = registry
                .lock()
                .map_err(|_| Error::Invalid("fleet owner closed"))?;
            for (machine, (_, incarnation)) in &self.labels {
                let agents = registry.agent_changes(machine, *incarnation);
                let Some(catalog) = self.catalogs.get(machine).filter(|_| !agents.is_empty())
                else {
                    continue;
                };
                changes.extend(
                    agents
                        .into_iter()
                        .map(|agents| (machine.clone(), catalog.identity.clone(), agents)),
                );
            }
        }
        Ok(changes)
    }
}
#[cfg(all(test, unix))]
impl Gate {
    /// A saved machine `id` on Home, behind `registry`, as a reconcile would
    /// leave it. For tests.
    pub(in crate::tmux_snapshot) fn install_test_route(
        &mut self,
        registry: Handle,
        id: &str,
        incarnation: uuid::Uuid,
    ) {
        self.registry = Some(registry);
        self.labels.insert(id.into(), ("Saved".into(), incarnation));
    }
    /// Saved machine `id`'s last catalog, as its first read would leave it.
    /// For tests.
    pub(in crate::tmux_snapshot) fn install_test_catalog(
        &mut self,
        id: &str,
        catalog: FleetCatalog,
    ) {
        self.catalogs.insert(id.into(), catalog);
    }
}
impl Local {
    pub(in super::super) fn open_fleet_agent(
        &mut self,
        request: u64,
        machine: String,
        incarnation: uuid::Uuid,
        scope: ServerScope,
        selection: AgentSelection,
    ) -> Result<(), Error> {
        // Revalidate the published route before starting navigation; its shared
        // source is used only for observations, never transferred into a terminal.
        let current = self.background_fleet.agent_routes()?.into_iter().any(|r| {
            r.machine == machine
                && r.incarnation == incarnation
                && r.source.is_some()
                && r.catalog
                    .is_some_and(|c| c.identity == selection.catalog_identity)
        });
        if !current {
            return Ok(());
        }
        self.select_fleet_route(
            request,
            Selection {
                machine,
                incarnation,
                target: CatalogTarget::Agent {
                    scope,
                    selection: Box::new(selection),
                },
            },
        )
    }
    pub(in super::super) fn open_observed_agent(
        &mut self,
        request: u64,
        scope: ServerScope,
        selection: AgentSelection,
    ) -> Result<bool, Error> {
        if !self.foreground || self.catalog_identity.as_ref() != Some(&selection.catalog_identity) {
            return Ok(false);
        }
        let token = self
            .targets
            .iter()
            .find(|(_, t)| t.scope == scope && t.live == selection.live_session_id)
            .map(|(key, _)| key.clone());
        let Some(token) = token else {
            return Ok(false);
        };
        self.open(request, token, selection.agent.pane_id.clone())?;
        if matches!(self.stage, Some(Stage::Open { .. })) {
            self.stage = Some(Stage::AgentOpen {
                target: Target {
                    scope,
                    live: selection.live_session_id.clone(),
                },
                selection: Box::new(selection),
            });
            return Ok(true);
        }
        Ok(false)
    }
}
/// For tests: saved machine `machine` with its last catalog, whose lane just
/// ended with the daemon's Close frame, so it is away and being retried.
#[cfg(test)]
impl Gate {
    pub(in super::super) fn away_for_test(
        &mut self,
        machine: &str,
        label: &str,
        incarnation: uuid::Uuid,
        catalog: FleetCatalog,
    ) {
        use herdr_client::tmux_daemon::{CatalogWatchError, Error as DaemonError};
        self.labels
            .insert(machine.into(), (label.into(), incarnation));
        self.catalogs.insert(machine.into(), catalog);
        self.agent_groups.insert(machine.into(), true);
        self.failed.insert(machine.into());
        self.recovery.failed(
            machine,
            incarnation,
            &DaemonError::CatalogWatch(Box::new(CatalogWatchError::Closed)),
            Instant::now(),
        );
    }
}
/// For tests: saved machine `machine` stops being retried, by a failure only
/// the user can fix or by the user disconnecting it.
#[cfg(test)]
impl Gate {
    pub(in super::super) fn give_up_for_test(
        &mut self,
        machine: &str,
        incarnation: uuid::Uuid,
        disconnected: bool,
    ) {
        use herdr_client::tmux_daemon::Error as DaemonError;
        if disconnected {
            self.disconnected.insert(machine.into());
        } else {
            self.recovery.failed(
                machine,
                incarnation,
                &DaemonError::RequestStatus(401),
                Instant::now(),
            );
        }
    }
}
#[cfg(all(test, unix))]
#[path = "browser_native_local_fleet_agents_tests.rs"]
mod tests;
