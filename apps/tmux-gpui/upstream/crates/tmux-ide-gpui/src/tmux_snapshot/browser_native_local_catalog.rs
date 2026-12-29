//! Native Home catalog. Only catalog tokens select scopes.
use super::*;
use herdr_client::tmux_daemon::Session;
impl Local {
    pub(super) fn receive_catalog(
        &mut self,
        snapshot: herdr_client::tmux_daemon::FleetCatalog,
        initial: bool,
    ) -> Result<(), Error> {
        self.seed_tabs(&snapshot);
        self.agents
            .seed(&snapshot, &self.machine_id, &self.machine_label);
        self.sources.seed_catalog(&snapshot)?;
        // Row ids carry over only within the same daemon identity; a different
        // daemon gets fresh ids, so nothing kept is attributed to it.
        let mut previous = std::mem::take(&mut self.targets);
        if self.catalog_identity.as_ref() != Some(&snapshot.identity) {
            previous.clear();
        }
        self.state.sessions.clear();
        self.catalog_identity = Some(snapshot.identity);
        self.service_version =
            crate::tmux_snapshot::diagnostics::service_version(snapshot.service_version);
        let servers = self.catalog_servers(snapshot.servers);
        if servers.is_empty() && self.recovery.is_some() {
            // No server is online right now. Recovery decides: the open
            // session's server may only be out of the daemon's sight.
            self.reconnect_catalog()?;
            return Ok(());
        }
        // Another machine whose daemon answered is connected, with or without a
        // tmux server (#1095): an empty list is its list.
        if servers.is_empty() && self.machine_id == "local" {
            if self.local_record.is_some() && self.uncertain_create.is_none() {
                return self.no_local_servers();
            }
            return self.unavailable_retrying("No online tmux servers");
        }
        self.local_creation.server_online();
        self.created_listed(&snapshot.sessions);
        self.new_session_listed(&snapshot.sessions);
        self.sessions.tmux_names.clear();
        self.state.local_session_create = None;
        for group in snapshot.sessions {
            for session in group.sessions {
                let id = previous
                    .iter()
                    .find(|(_, target)| {
                        target.scope == group.scope && target.live == session.live_session_id
                    })
                    .map(|(id, _)| id.clone())
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                self.catalog_session(&id, &group.scope, &session)?;
                let label = session.plain_name().to_owned();
                self.targets.insert(
                    id.clone(),
                    Target {
                        scope: group.scope.clone(),
                        live: session.live_session_id,
                    },
                );
                self.state.sessions.push(Choice {
                    id,
                    label,
                    pane_count: Some(u64::from(session.pane_count)),
                    largest_window: session.largest_window_pane_count.map(u64::from),
                    window_id: None,
                    browser_icon: None,
                    display_name_source: None,
                    window_label: None,
                });
            }
        }
        if self.state.selected_server.as_ref().is_some_and(|selected| {
            self.state
                .fleet
                .as_ref()
                .is_none_or(|fleet| !selected.valid(fleet))
        }) {
            self.state.selected_server = None;
        }
        self.state.home_phase = HomePhase::Live;
        self.state.session_catalog_complete = true;
        self.cache_catalog();
        if self.remote_session_catalog()? {
            return Ok(());
        }
        self.state.status = self.listed_status().into();
        self.creation_status();
        if !initial
            || (!self.tab_catalog()?
                && !self.fleet_open_catalog()?
                && !self.navigate_catalog()?
                && !self.reconnect_catalog()?
                && !self.resume_catalog()?)
        {
            self.publish()?;
            if initial && self.local_record.is_some() && self.selected_profile.is_none() {
                self.read_registry();
            }
        }
        Ok(())
    }

    pub(super) fn catalog_servers(&mut self, entries: Vec<ServerRegistration>) -> Vec<ServerScope> {
        let previous = self
            .state
            .fleet
            .as_ref()
            .and_then(|fleet| fleet.groups.first())
            .map(|group| group.servers.clone())
            .unwrap_or_default();
        let omitted_servers = entries.len().saturating_sub(32) as u64;
        let mut scopes = Vec::new();
        let servers = entries
            .into_iter()
            .take(32)
            .map(|entry| match entry {
                ServerRegistration::Online { label, scope } => {
                    scopes.push(scope.clone());
                    let selection = previous
                        .iter()
                        .find(|server| {
                            server.id == scope.server_id
                                && server.generation.as_ref() == Some(&scope.generation)
                        })
                        .and_then(|server| server.selection.clone())
                        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    fleet::Server {
                        id: scope.server_id,
                        label,
                        state: fleet::ServerPhase::Online,
                        generation: Some(scope.generation),
                        selection: Some(selection),
                    }
                }
                ServerRegistration::Offline { label, server_id } => fleet::Server {
                    id: server_id,
                    label,
                    state: fleet::ServerPhase::Offline,
                    generation: None,
                    selection: None,
                },
            })
            .collect();
        self.state.fleet = Some(fleet::Fleet {
            preferences: None,
            omitted_groups: 0,
            groups: vec![fleet::Group {
                id: self.machine_id.clone(),
                label: self.machine_label.clone(),
                state: fleet::Phase::Ready,
                collapsed: false,
                collapse_action: None,
                diagnostic: None,
                conflict: false,
                retry: None,
                accept: None,
                disconnect: None,
                away: None,
                omitted_sessions: 0,
                sessions: Vec::new(),
                servers,
                omitted_servers,
            }],
        });
        scopes
    }
    pub(super) fn catalog_session(
        &mut self,
        token: &str,
        scope: &ServerScope,
        session: &Session,
    ) -> Result<(), Error> {
        self.sessions.tmux_names.insert(
            session.live_session_id.clone(),
            session.session_name.clone(),
        );
        let identity = self
            .catalog_identity
            .as_ref()
            .ok_or(Error::Invalid("native catalog identity missing"))?;
        let stable_key =
            identity.session_key(&self.machine_id, scope, &session.live_session_id, false)?;
        let Some(group) = self
            .state
            .fleet
            .as_mut()
            .and_then(|fleet| fleet.groups.first_mut())
        else {
            return Ok(());
        };
        if group.sessions.len() == 128 {
            group.omitted_sessions += 1;
            return Ok(());
        }
        group.sessions.push(fleet::Session {
            server_id: Some(scope.server_id.clone()),
            favorite: false,
            favorite_action: None,
            active: false,
            id: stable_key,
            name: session.plain_name().to_owned(),
            pane_count: u64::from(session.pane_count),
            window_count: session.window_count.map(u64::from),
            largest_window: session.largest_window_pane_count.map(u64::from),
            last_activity: session.last_activity,
            favicon: session
                .favicon
                .as_ref()
                .and_then(|f| fleet::favicon(&f.mime, &f.data)),
            session_id: Some(session.live_session_id.clone()),
            selection: Some(token.into()),
        });
        Ok(())
    }
    pub(super) fn select_server(&mut self, request: u64, selection: String) -> Result<(), Error> {
        let Some(server) = self
            .state
            .fleet
            .as_ref()
            .and_then(|fleet| fleet.server(&selection))
            .cloned()
        else {
            return self.selection_refused(request);
        };
        if self.state.surface == Surface::Workspace {
            // The top-bar creation action uses the already published server capability.
            // Retire the client attachment, never the tmux session, before showing Home.
            self.cancel()?;
            self.state = State {
                request,
                home_phase: HomePhase::Live,
                fleet: self.state.fleet.clone(),
                sessions: self.state.sessions.clone(),
                status: "Connected".into(),
                ..State::default()
            };
        }
        self.state.request = request;
        self.accept_server(server)
    }
    pub(super) fn accept_server(&mut self, server: fleet::Server) -> Result<(), Error> {
        let Some(generation) = server.generation else {
            return Ok(());
        };
        self.state.selected_server = Some(fleet::SelectedServer {
            machine_id: self.machine_id.clone(),
            machine_label: self.machine_label.clone(),
            server_id: server.id,
            generation,
            label: server.label,
        });
        self.creation_status();
        self.publish()
    }
}

#[cfg(test)]
#[path = "browser_native_local_catalog_tests.rs"]
mod tests;
