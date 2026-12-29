//! Native owner command dispatch.
use super::*;
impl Local {
    pub(super) fn command(&mut self, command: Command) -> Result<(), Error> {
        self.preempt_background_preference(&command)?;
        self.person_connects(&command);
        match command {
            Command::BrowserControls {
                request,
                id,
                command,
            } => {
                if self.browser_controls(request, id, command).is_err() {
                    self.browser_controls = Default::default();
                    self.state.browser_controls.clear();
                    self.publish()?;
                }
                Ok(())
            }
            command @ Command::OpenWorkspaceFleetAgent { .. } => {
                self.open_workspace_fleet_agent(command)
            }
            command @ (Command::PaletteObserve { .. } | Command::AttentionObserve { .. }) => {
                self.observe_picker(command)
            }
            command @ (Command::OpenPaletteAgent { .. } | Command::OpenAttentionAgent { .. }) => {
                self.open_picker_agent(command)
            }
            Command::HomeAgentRecovery {
                request,
                roster_revision,
                action,
            } => self.recover_agents(request, roster_revision, action),
            Command::HomeAgentFilter {
                request,
                roster_revision,
                machine_id,
            } => self.filter_agents(request, roster_revision, machine_id),
            command @ (Command::OpenAgent { .. } | Command::OpenWorkspaceAgent { .. }) => {
                self.open_agent(command)
            }
            Command::CreateLocalSession { request, action } => {
                self.create_local_session(request, action)
            }
            Command::CreateRemoteSession {
                request,
                action,
                again,
            } => self.create_remote_session(request, action, again),
            Command::LocalSetup { request } => self.start_local_setup(request),
            Command::SessionTab {
                request,
                from_request,
                revision,
                action,
            } => self.navigate_tab(crate::tmux_snapshot::session_tabs::Result {
                request,
                from_request,
                revision,
                action,
                outcome: crate::tmux_snapshot::session_tabs::Outcome::Rejected,
            }),
            Command::SessionHistory {
                request,
                from_request,
                revision,
                action,
            } => self.navigate_history(crate::tmux_snapshot::session_history::Rejected {
                request,
                from_request,
                revision,
                action,
            }),
            Command::FleetPreference {
                request,
                revision,
                action,
                enabled,
            } => self.preference_command(request, revision, action, enabled),
            command @ (Command::FleetRetry { .. }
            | Command::FleetUseMachine { .. }
            | Command::FleetDisconnect { .. }) => self.fleet_control(command),
            Command::NativeOwnerAction { request } => self.owner_action(request),
            Command::NativeEditorOpen { value } => self.open_editor(value),
            Command::NativeEditorCancel { value } => {
                self.cancel_editor(Some(&value));
                Ok(())
            }
            Command::MachineProfile {
                request,
                id,
                revision,
            } => self.select_machine(request, id, revision),
            Command::Machine {
                request,
                ssh_target: Some(target),
            } => self.add_machine(request, target),
            Command::Machine {
                request,
                ssh_target: None,
            } => self.switch_local(request),
            Command::Machines { request, operation } => self.machine_operation(request, operation),
            Command::FleetServer { request, selection } => self.fleet_server(request, selection),
            Command::FleetSession { request, selection } if request > self.state.request => {
                self.fleet_session(request, selection)
            }
            Command::CreateSession { request, from } => self.new_session(request, from),
            Command::RenameSession {
                id,
                name,
                elsewhere,
            } => self.rename_session(id, name, elsewhere),
            Command::NativeHistory {
                id,
                request,
                operation_id,
                body,
                ..
            } => self.history(id, request, operation_id, body),
            // #978: Home may park the open route; a refresh closes it.
            Command::Home { request } if request > self.state.request => self.home_parking(request),
            Command::Refresh { request } if request > self.state.request => self.home(request),
            Command::UseMachine {
                request,
                machine,
                environment,
            } if request > self.state.request => self.use_machine(request, &machine, &environment),
            Command::Session { request, id } if request > self.state.request => {
                self.open(request, id, None)
            }
            Command::Pane { request, id } if request > self.state.request => {
                if (self.state.panes.iter().any(|pane| pane.id == id)
                    || self.listed_panes.contains_key(&id))
                    && let Some(key) = self.state.selected_session.clone()
                {
                    return self.open(request, key, Some(id));
                }
                Ok(())
            }
            Command::Presence { active, revision } => {
                if revision < self.presence_revision {
                    return Ok(());
                }
                if !active || revision != self.presence_revision {
                    self.cancel_editor(None);
                }
                if !active && matches!(self.stage, Some(Stage::AgentOpen { .. })) {
                    self.unavailable("Agent selection interrupted — refresh to inspect sessions")?;
                }
                self.local_creation_presence(active)?;
                self.setup_presence(active)?;
                self.presence_revision = revision;
                if active && !self.foreground {
                    // Back at the window: try now, whatever the backoff says.
                    self.reconnect_now(self.state.request)?;
                }
                let was = std::mem::replace(&mut self.foreground, active);
                self.remote_session_presence(was)?;
                if !active
                    && matches!(
                        self.stage,
                        Some(
                            Stage::Machines {
                                change: Some(_),
                                ..
                            } | Stage::AddMachine { .. }
                        )
                    )
                    && !self.submitted
                {
                    self.cancel_registry();
                    self.stage = None;
                    self.publish()?;
                }
                if !self.lease_allowed() && matches!(self.stage, Some(Stage::Issue { .. })) {
                    self.worker.cancel();
                    self.submitted = false;
                }
                if self.active.is_none() {
                    self.publish()?;
                }
                Ok(())
            }
            Command::NativePaneSelected {
                id,
                from_request,
                request,
                pane,
            } => {
                if let Some(route) = &mut self.active
                    && route.id == id
                    && route.request == from_request
                    && request > route.request
                {
                    self.split.cancel();
                    if matches!(
                        self.stage,
                        Some(Stage::History { .. } | Stage::Editor { .. } | Stage::Owner { .. })
                    ) {
                        self.worker.cancel();
                        self.stage = None;
                        self.submitted = false;
                    }
                    self.editor = Default::default();
                    self.owner = Default::default();
                    self.navigation.tabs.advance(from_request, request);
                    route.request = request;
                    self.state.request = request;
                    self.state.selected_pane = Some(pane);
                } else if self.active.is_none()
                    && self.recovery.is_some()
                    && from_request == self.state.request
                    && request > from_request
                {
                    // #871: the route was dropped for recovery after the loop
                    // moved it to `request`. The loop now refuses any open
                    // older than that, so the reopen must carry it. Dropping
                    // the route cancelled any tab switch, so no tab moves.
                    self.state.request = request;
                    self.state.selected_pane = Some(pane.clone());
                    self.reconnect_select(&pane);
                    self.publish()?;
                }
                Ok(())
            }
            Command::NativeTerminalReady {
                id,
                request,
                generation,
                live_session_id,
                input_ready,
                coherent,
                presence_revision,
                ..
            } => {
                if !(coherent
                    && self.active.as_ref().is_some_and(|r| {
                        r.id == id
                            && r.request == request
                            && r.target.scope.generation == generation
                            && r.target.live == live_session_id
                    }))
                {
                    return Ok(());
                }
                let current = presence_revision == self.presence_revision;
                // An inactive window has no input to wait for: its stream is
                // back once frames flow. A visit still needs the active window.
                if !(current && (input_ready || !self.foreground)) {
                    return Ok(());
                }
                if let Some(recovery) = self.recovery.take() {
                    self.flap.recovered(recovery.attempts());
                    // Drop the Reconnecting badge and Retry button.
                    self.state.status = "Connected".into();
                    self.publish()?;
                }
                // #806: say once why another window than the wanted one is up.
                if let Some(notice) = self.active.as_mut().and_then(|r| r.notice.take()) {
                    self.state.status = notice.into();
                    self.publish()?;
                }
                if input_ready && self.foreground {
                    self.accept_visit()?;
                }
                Ok(())
            }
            command @ Command::NativeTerminalCatalog { .. } => self.native_catalog(command),
            Command::Appearance { system } => {
                if let Some(owner) = &mut self.appearance
                    && owner.system(system)
                {
                    self.state.appearance = Some(owner.publication());
                    self.publish()?;
                }
                Ok(())
            }
            Command::Theme { id } => {
                if let Some(owner) = &mut self.appearance {
                    owner.select(&id);
                    self.state.appearance = Some(owner.publication());
                    self.publish()?;
                }
                Ok(())
            }
            Command::ThemeFor { side, id } => {
                if let Some(owner) = &mut self.appearance {
                    owner.select_for(side, &id);
                    self.state.appearance = Some(owner.publication());
                    self.publish()?;
                }
                Ok(())
            }
            Command::NativeSplitLayout {
                id,
                request,
                sequence,
                window,
                ..
            } => {
                if let Some(response) =
                    self.split
                        .request(self.active.as_ref(), id, request, sequence, window)?
                {
                    self.emit(Incoming::Split(response))?;
                }
                Ok(())
            }
            Command::NativeTerminalRefresh {
                id,
                request,
                preferred_pane,
            } if self.foreground => {
                if self
                    .active
                    .as_ref()
                    .is_some_and(|route| route.id == id && route.request == request)
                    && let Some(key) = self.state.selected_session.clone()
                {
                    return self.open(request, key, preferred_pane);
                }
                Ok(())
            }
            // An inactive window gets no lease for a new open, so its stream is
            // put back by a recovery that reads the session's panes again.
            Command::NativeTerminalRefresh {
                id,
                request,
                preferred_pane,
            } => {
                if (self.active.as_ref())
                    .is_some_and(|route| route.id == id && route.request == request)
                {
                    return self.reconnect_refresh(preferred_pane);
                }
                Ok(())
            }
            Command::RetryReconnect { request } => self.reconnect_asked(request),
            Command::NativeTerminalInterrupted {
                id,
                request,
                generation,
                live_session_id,
                cause,
                ..
            } => {
                if self.active.as_ref().is_some_and(|route| {
                    route.id == id
                        && route.request == request
                        && route.target.scope.generation == generation
                        && route.target.live == live_session_id
                }) {
                    return self.reconnect_after(cause);
                }
                Ok(())
            }
            Command::FleetSession { .. }
            | Command::Home { .. }
            | Command::Refresh { .. }
            | Command::UseMachine { .. }
            | Command::Session { .. }
            | Command::Pane { .. } => Ok(()),
            // Unsupported development-path actions must not leave a pending
            // controller authorization waiting for a helper that does not exist.
            _ => self.unavailable(
                "This action is not yet available in the native catalog development path",
            ),
        }
    }
}
