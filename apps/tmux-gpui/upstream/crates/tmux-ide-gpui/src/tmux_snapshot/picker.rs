//! Bounded catalog switcher. Labels are searchable display text, never command targets.
pub(super) mod attention;
#[cfg(feature = "visual-capture")]
mod capture;
pub(super) mod commands;
mod fleet_servers;
mod fonts;
mod keys;
mod machine;
pub(super) use machine::target as ssh_target;
mod machine_edit;
mod machine_remove;
mod navigation_commands;
mod new_agent;
pub(super) mod new_pane_rows;
pub(super) mod palette;
mod pane_commands;
pub(super) mod plugins;
mod port_forward;
pub(super) mod reference;
mod render;
mod saved_machines;
mod sidebar_visibility;
mod theme_style;
use super::{SnapshotView, browser, browser_ui::Selection};
use crate::search_input::{Changed, SearchInput};
use commands::Action;
#[cfg(test)]
use commands::command_rows;
use gpui::{prelude::*, *};
use nucleo_matcher::{
    Config, Matcher, Utf32String,
    pattern::{CaseMatching, Normalization, Pattern},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Target {
    DirectNavigation(navigation_commands::Captured),
    Font(super::terminal_font::Choice),
    MachineEdit {
        id: String,
        revision: u64,
    },
    MachineRemove {
        id: String,
        revision: u64,
    },
    FleetServer(Option<String>),
    PaneAction {
        captured: Option<super::pane_actions::Target>,
        action: pane_commands::Action,
    },
    NewPane {
        captured: Option<super::pane_actions::Target>,
        kind: new_pane_rows::Kind,
        place: new_pane_rows::Place,
    },
    Machine {
        id: String,
        revision: u64,
    },
    MachineToggle {
        id: String,
        revision: u64,
        enabled: bool,
    },
    FleetRetry(String),
    FleetDisconnect(String),
    Attention {
        scope: u64,
        revision: u64,
        key: String,
    },
    Session(String),
    FleetSession {
        selection: String,
        session_id: String,
    },
    Pane(String),
    Theme(String),
    Command(Action),
    Plugin(plugins::Target),
    ForwardPort(u16),
    StopForward(u16),
}
#[derive(Clone)]
pub(super) struct Row {
    target: Target,
    label: String,
}
#[cfg(test)]
impl Row {
    pub(in crate::tmux_snapshot) fn label(&self) -> &str {
        &self.label
    }
    pub(in crate::tmux_snapshot) fn command(&self) -> Option<Action> {
        match &self.target {
            Target::Command(action) => Some(*action),
            _ => None,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Font,
    Reference,
    Help,
    WhatsNew,
    Attention,
    Navigation,
    Theme,
    Commands,
    Machine,
    SavedMachines,
    ManageMachines,
    Plugins,
    ForwardPort,
}
impl Mode {
    fn is_reference(self) -> bool {
        matches!(self, Self::Reference | Self::Help | Self::WhatsNew)
    }
}
pub(super) struct Picker {
    mode: Mode,
    pane_scope: Option<super::pane_actions::Target>,
    error: Option<&'static str>,
    note: Option<&'static str>,
    removal: Option<machine_remove::Confirmation>,
    edit: Option<machine_edit::Form>,
    machine: Option<machine::Form>,
    agent: Option<new_agent::Form>,
    plugins: Option<plugins::Session>,
    search: Entity<SearchInput>,
    _changed: Subscription,
    rows: Vec<Row>,
    selected: usize,
    request: u64,
    scroll: ScrollHandle,
    place: new_pane_rows::Place,
}
fn rows(state: &browser::State, query: &str) -> Vec<Row> {
    let query: String = query.chars().take(256).collect();
    let pattern = Pattern::parse(&query, CaseMatching::Ignore, Normalization::Smart);
    let mut matcher = Matcher::new(Config::DEFAULT);
    let mut matches = Vec::new();
    for (pane, choices) in [(false, &state.sessions), (true, &state.panes)] {
        if !pane && state.fleet.is_some() {
            continue;
        }
        for choice in choices.iter().take(512) {
            let label = format!(
                "{} · {}",
                if pane { "Pane" } else { "Session" },
                choice.label.chars().take(256).collect::<String>()
            );
            let text: Utf32String = label.as_str().into();
            if let Some(score) = pattern.score(text.slice(..), &mut matcher) {
                matches.push((
                    score,
                    Row {
                        target: if pane {
                            Target::Pane(choice.id.clone())
                        } else {
                            Target::Session(choice.id.clone())
                        },
                        label,
                    },
                ));
            }
        }
    }
    if let Some(fleet) = &state.fleet {
        for group in &fleet.groups {
            for session in &group.sessions {
                let (Some(selection), Some(session_id)) = (&session.selection, &session.session_id)
                else {
                    continue;
                };
                let label = session
                    .server_id
                    .as_ref()
                    .and_then(|id| group.servers.iter().find(|server| &server.id == id))
                    .map_or_else(
                        || format!("{} · {}", group.label, session.name),
                        |server| format!("{} · {} · {}", group.label, server.label, session.name),
                    );
                let text: Utf32String = label.as_str().into();
                if let Some(score) = pattern.score(text.slice(..), &mut matcher) {
                    matches.push((
                        score,
                        Row {
                            target: Target::FleetSession {
                                selection: selection.clone(),
                                session_id: session_id.clone(),
                            },
                            label,
                        },
                    ));
                }
            }
        }
    }
    matches.extend(
        fleet_servers::rows(state, "")
            .into_iter()
            .filter_map(|row| {
                let text: Utf32String = row.label.as_str().into();
                pattern
                    .score(text.slice(..), &mut matcher)
                    .map(|score| (score, row))
            }),
    );
    matches.sort_by_key(|item| std::cmp::Reverse(item.0));
    matches.into_iter().take(32).map(|(_, row)| row).collect()
}
fn theme_rows(state: &browser::State, query: &str) -> Vec<Row> {
    let query = query.to_lowercase();
    state.appearance.as_ref().map_or_else(Vec::new, |a| {
        a.options
            .iter()
            .filter(|o| {
                format!("{} {}", o.id, o.name)
                    .to_lowercase()
                    .contains(&query)
            })
            .map(|o| Row {
                target: Target::Theme(o.id.clone()),
                label: o.name.clone(),
            })
            .collect()
    })
}
fn current(state: &browser::State, target: &Target) -> bool {
    match target {
        Target::DirectNavigation(captured) => captured.current(state),
        Target::Font(_) => true,
        Target::FleetDisconnect(token) => state.fleet.as_ref().is_some_and(|fleet| {
            fleet
                .groups
                .iter()
                .any(|group| group.disconnect.as_ref() == Some(token))
        }),
        Target::FleetRetry(token) => state.fleet.as_ref().is_some_and(|fleet| {
            fleet
                .groups
                .iter()
                .any(|group| group.retry.as_ref() == Some(token))
        }),
        Target::MachineEdit { id, revision } | Target::MachineRemove { id, revision } => {
            state.machines.as_ref().is_some_and(|registry| {
                registry.available
                    && !registry.pending
                    && registry.revision == *revision
                    && registry.machines.iter().any(|p| &p.id == id)
            })
        }
        Target::MachineToggle {
            id,
            revision,
            enabled,
        } => state.machines.as_ref().is_some_and(|registry| {
            registry.available
                && !registry.pending
                && registry.revision == *revision
                && registry
                    .machines
                    .iter()
                    .any(|profile| profile.id == *id && profile.enabled != *enabled)
        }),
        Target::Machine { id, revision } => state.machines.as_ref().is_some_and(|registry| {
            registry.available
                && registry.revision == *revision
                && registry
                    .machines
                    .iter()
                    .any(|profile| profile.id == *id && profile.enabled)
        }),
        Target::FleetSession {
            selection,
            session_id,
        } => state
            .fleet
            .as_ref()
            .and_then(|f| f.session(selection))
            .is_some_and(|s| s.session_id.as_ref() == Some(session_id)),
        Target::Attention {
            scope,
            revision,
            key,
        } => state.attention_agents.as_ref().is_some_and(|p| {
            p.scope == *scope
                && p.roster.revision == *revision
                && p.roster.available(key)
                && p.roster.rows.iter().any(|r| r.key == *key && r.attention)
        }),
        Target::PaneAction { captured, .. } | Target::NewPane { captured, .. } => captured
            .as_ref()
            .is_some_and(|target| target.current(state)),
        Target::FleetServer(token) => token.as_ref().is_some_and(|token| {
            state
                .fleet
                .as_ref()
                .is_some_and(|fleet| fleet.server(token).is_some())
        }),
        Target::Command(action) => action.available(state),
        Target::Plugin(target) => *target != plugins::Target::Info,
        // The window's own forwards; their handler checks the machine.
        Target::ForwardPort(_) | Target::StopForward(_) => true,
        Target::Session(id) => state.sessions.iter().any(|c| &c.id == id),
        Target::Pane(id) => state.panes.iter().any(|c| &c.id == id),
        Target::Theme(id) => state
            .appearance
            .as_ref()
            .is_some_and(|a| a.options.iter().any(|o| &o.id == id)),
    }
}
impl SnapshotView {
    pub(in crate::tmux_snapshot) fn retry_fleet_machine(
        &mut self,
        request: u64,
        token: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.browser_commands.is_none()
            || request != self.browser_request
            || !self.browser_state.fleet.as_ref().is_some_and(|fleet| {
                fleet
                    .groups
                    .iter()
                    .any(|g| g.retry.as_deref() == Some(token))
            })
        {
            return false;
        }
        if self.browser_commands.as_ref().is_some_and(|sender| {
            sender
                .try_send(browser::Command::FleetRetry {
                    request,
                    retry: token.into(),
                })
                .is_ok()
        }) {
            return true;
        }
        // Home and F5 share the same visible failure surface; do not silently close it.
        if self.picker.is_none() {
            self.open_commands(window, cx);
        }
        if let Some(picker) = &mut self.picker {
            picker.error = Some("Couldn't retry. Try again.");
        }
        cx.notify();
        false
    }

    pub(in crate::tmux_snapshot) fn disconnect_fleet_machine(
        &mut self,
        request: u64,
        token: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.browser_commands.is_none()
            || request != self.browser_request
            || !self.browser_state.fleet.as_ref().is_some_and(|fleet| {
                fleet
                    .groups
                    .iter()
                    .any(|g| g.disconnect.as_deref() == Some(token))
            })
        {
            return false;
        }
        if self.browser_commands.as_ref().is_some_and(|sender| {
            sender
                .try_send(browser::Command::FleetDisconnect {
                    request,
                    disconnect: token.into(),
                })
                .is_ok()
        }) {
            return true;
        }
        // Home and F5 share the same visible failure surface; do not silently close it.
        if self.picker.is_none() {
            self.open_commands(window, cx);
        }
        if let Some(picker) = &mut self.picker {
            picker.error = Some("Couldn't disconnect. Try again.");
        }
        cx.notify();
        false
    }

    pub(super) fn close_header_pane(
        &mut self,
        target: super::pane_actions::Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.begin_pane_close(target, window, cx);
    }
    pub(super) fn open_header_actions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = super::pane_actions::Target::capture(&self.browser_state) else {
            return;
        };
        self.open_commands(window, cx);
        if let Some(picker) = &mut self.picker {
            picker.pane_scope = Some(target);
            picker.search.update(cx, |input, cx| {
                input.set_placeholder("Search pane actions…", cx)
            });
        }
        self.refresh_picker(cx);
    }
    pub(super) fn open_commands(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_picker_mode(Mode::Commands, window, cx);
        self.reopen_palette();
        self.sync_palette_query(cx);
    }
    pub(super) fn open_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_picker_mode(Mode::Navigation, window, cx);
    }
    pub(super) fn open_theme_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // About keeps the keyboard: the menu bar's item waits, as its other
        // items do (`picker_key`'s About guard).
        if self.browser_state.appearance.is_some() && self.about.is_none() {
            self.open_picker_mode(Mode::Theme, window, cx);
        }
    }
    pub(super) fn copy_diagnostics(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.marked.is_empty() || self.session_edit.is_some() || self.pane_actions.is_some() {
            return;
        }
        let mut state = self.browser_state.clone();
        if !self.diagnostics_live() {
            state.diagnostics = None;
        }
        if !self.service_version_live() {
            state.service_version = None;
        }
        let report = super::diagnostics::build(&state, self.developer_mode.enabled);
        self.present_diagnostics(report, window, cx);
    }
    /// Whether the reported CLI, daemon and tmux versions belong to the
    /// connection the window shows now; otherwise they may be stale.
    pub(super) fn diagnostics_live(&self) -> bool {
        self.browser_commands.is_some()
            && self.browser_state.request == self.browser_request
            && self.presence.ready()
            && self.frame.is_some()
            && self.browser_state.input_ready
            && !self.browser_state.retained_preview
            && self.browser_state.surface == browser::Surface::Workspace
    }
    /// Whether the service version belongs to the connection shown now.
    pub(super) fn service_version_live(&self) -> bool {
        self.browser_commands.is_some()
            && self.browser_state.request == self.browser_request
            && self.presence.ready()
    }
    /// Commands → What's new: from About's link and What's new's card
    /// (onboarding A5).
    pub(super) fn open_whats_new(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_picker_mode(Mode::WhatsNew, window, cx);
    }
    fn present_diagnostics(
        &mut self,
        report: Result<String, super::diagnostics::Error>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_picker_mode(Mode::Commands, window, cx);
        if let Some(picker) = self.picker.as_mut() {
            match report {
                Ok(text) => {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    picker.note = Some(
                        "Diagnostics copied. Terminal content and private connection details are excluded.",
                    );
                }
                Err(_) => {
                    picker.error = Some("Could not prepare diagnostics. Clipboard unchanged.")
                }
            }
        }
        cx.notify();
    }
    fn open_picker_mode(&mut self, mode: Mode, window: &mut Window, cx: &mut Context<Self>) {
        if self.browser_commands.is_none() && mode != Mode::Commands {
            return;
        }
        if mode == Mode::Font {
            self.list_terminal_fonts(cx);
        }
        self.sidebar_keyboard.active = false;
        self.cancel_attention();
        self.cancel_palette();
        self.header_controls = Default::default();
        self.pending_session_open = None;
        self.pane_actions = None;
        self.session_edit = None;
        self.divider = None;
        self.discard_composition(cx);
        self.clear_selection(cx);
        let search = cx.new(|cx| {
            let mut input = SearchInput::new(cx).with_max_bytes(1024);
            input.set_placeholder(
                match mode {
                    Mode::Font => "Search installed terminal fonts…",
                    Mode::Reference => "Search keyboard shortcuts…",
                    Mode::Help => "Search help…",
                    Mode::WhatsNew => "Search native preview changes…",
                    Mode::Attention => "Search attention agents…",
                    Mode::SavedMachines => "Search saved machines…",
                    Mode::ManageMachines => "Search machine actions…",
                    Mode::Machine => "SSH alias or user@host",
                    Mode::Theme => "Search themes…",
                    Mode::Commands => "Search commands…",
                    Mode::Navigation => "Search sessions and panes…",
                    Mode::Plugins => "Search plugin commands, or type a value…",
                    Mode::ForwardPort => "Port on this machine, for example 3000",
                },
                cx,
            );
            input.set_appearance(crate::config::Config::default().ui, self.theme(), cx);
            input
        });
        let changed = cx.subscribe(&search, |view, _, _: &Changed, cx| {
            view.refresh_picker(cx);
            cx.notify();
        });
        search.read(cx).focus.clone().focus(window, cx);
        self.picker = Some(Picker {
            mode,
            pane_scope: None,
            error: None,
            note: None,
            removal: None,
            edit: None,
            machine: (mode == Mode::Machine).then(|| machine::Form::new(cx)),
            agent: None,
            plugins: None,
            search,
            _changed: changed,
            rows: if mode == Mode::Font {
                fonts::rows(&self.terminal_font, "")
            } else if mode.is_reference() {
                reference::rows(mode, "")
            } else if mode == Mode::Attention {
                Vec::new()
            } else if mode == Mode::ManageMachines {
                saved_machines::management_rows(&self.browser_state, "")
            } else if mode == Mode::SavedMachines {
                saved_machines::rows(&self.browser_state, "")
            } else if mode == Mode::Machine {
                Vec::new()
            } else if mode == Mode::Commands {
                let mut rows = commands::command_rows_with_settings(
                    &self.browser_state,
                    "",
                    self.sidebar_hidden,
                    self.developer_mode.enabled,
                    self.cursor_motion.enabled,
                );
                rows.extend(commands::new_pane_rows(self.new_pane_asks(), ""));
                rows.extend(port_forward::command_rows(&self.port_forwards, ""));
                rows
            } else if mode == Mode::ForwardPort {
                port_forward::rows(
                    &self.port_forwards,
                    &self.browser_state.remote_copy.machine,
                    "",
                )
            } else if mode == Mode::Theme {
                theme_rows(&self.browser_state, "")
            } else {
                rows(&self.browser_state, "")
            },
            selected: 0,
            request: self.browser_request,
            scroll: ScrollHandle::new(),
            place: Default::default(),
        });
        if let Some(picker) = &mut self.picker {
            navigation_commands::retain_palette_scope(&mut picker.rows, self.palette.active);
            navigation_commands::bind(&mut picker.rows, picker.search.entity_id());
        }
        cx.notify();
    }
    pub(super) fn refresh_picker(&mut self, cx: &mut Context<Self>) {
        self.sync_palette_query(cx);
        if self.attention.active.is_some_and(|(request, _)| {
            request != self.browser_request || self.browser_commands.is_none()
        }) {
            self.cancel_attention();
            self.cancel_palette();
        }
        let theme = self.theme();
        let asks = self.new_pane_asks();
        let Some(picker) = &mut self.picker else {
            return;
        };
        picker.search.update(cx, |input, cx| {
            input.set_appearance(crate::config::Config::default().ui, theme, cx)
        });
        if (self.browser_commands.is_none() && picker.mode != Mode::Commands)
            || picker.pane_scope.as_ref().is_some_and(|target| {
                !self.presence.ready() || !target.current(&self.browser_state)
            })
            || (picker.mode != Mode::Theme
                && (picker.request != self.browser_request
                    || (picker.mode == Mode::Navigation
                        && rows(&self.browser_state, "").is_empty())))
        {
            self.picker = None;
            return;
        }
        picker.rows = if picker.mode == Mode::Font {
            fonts::rows(&self.terminal_font, picker.search.read(cx).text())
        } else if picker.mode.is_reference() {
            reference::rows(picker.mode, picker.search.read(cx).text())
        } else if picker.mode == Mode::Attention {
            attention::rows(
                &self.browser_state,
                self.attention.active,
                picker.search.read(cx).text(),
            )
        } else if picker.mode == Mode::ManageMachines {
            saved_machines::management_rows(&self.browser_state, picker.search.read(cx).text())
        } else if picker.mode == Mode::SavedMachines {
            saved_machines::rows(&self.browser_state, picker.search.read(cx).text())
        } else if picker.mode == Mode::Machine {
            Vec::new()
        } else if picker.mode == Mode::Commands {
            let mut rows = commands::command_rows_with_settings(
                &self.browser_state,
                picker.search.read(cx).text(),
                self.sidebar_hidden,
                self.developer_mode.enabled,
                self.cursor_motion.enabled,
            );
            rows.extend(commands::new_pane_rows(asks, picker.search.read(cx).text()));
            rows.extend(port_forward::command_rows(
                &self.port_forwards,
                picker.search.read(cx).text(),
            ));
            rows
        } else if picker.mode == Mode::ForwardPort {
            port_forward::rows(
                &self.port_forwards,
                &self.browser_state.remote_copy.machine,
                picker.search.read(cx).text(),
            )
        } else if picker.mode == Mode::Theme {
            theme_rows(&self.browser_state, picker.search.read(cx).text())
        } else if let Some(session) = picker.plugins.as_ref() {
            plugins::rows(session, picker.search.read(cx).text())
        } else {
            let text = picker.search.read(cx).text();
            let mut found = rows(&self.browser_state, text);
            found.extend(new_pane_rows::rows(&self.browser_state, text, picker.place));
            found
        };
        navigation_commands::retain_palette_scope(&mut picker.rows, self.palette.active);
        navigation_commands::bind(&mut picker.rows, picker.search.entity_id());
        if picker.pane_scope.is_some() {
            picker.rows.retain(|row| matches!(&row.target, Target::PaneAction { action, .. }
                if !matches!(action, pane_commands::Action::NewWindow | pane_commands::Action::NewAgent)));
        }
        picker.selected = picker.selected.min(picker.rows.len().saturating_sub(1));
    }
    pub(super) fn close_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel_attention();
        self.cancel_palette();
        self.picker = None;
        self.terminal_focus.focus(window, cx);
        cx.notify();
    }
    /// Opens Add machine: Home's left list and the capture example.
    pub(super) fn open_add_machine(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_picker_mode(Mode::Machine, window, cx);
    }

    fn choose_picker(&mut self, target: Target, window: &mut Window, cx: &mut Context<Self>) {
        if self.picker.as_ref().is_some_and(|p| p.mode.is_reference()) {
            return;
        }
        if let Target::Font(choice) = &target {
            if self
                .picker
                .as_ref()
                .is_some_and(|p| p.mode == Mode::Font && p.request == self.browser_request)
            {
                self.choose_terminal_font(choice.clone(), cx);
            }
            return;
        }
        if self.picker.as_ref().is_some_and(|p| p.mode == Mode::Font) {
            return;
        }
        if let Target::Plugin(plugin) = target {
            self.choose_plugin(plugin, window, cx);
            return;
        }
        if let Some(scope) = self
            .picker
            .as_ref()
            .and_then(|picker| picker.pane_scope.as_ref())
            && !matches!(&target, Target::PaneAction { captured: Some(captured), action }
                if captured == scope && !matches!(action, pane_commands::Action::NewWindow | pane_commands::Action::NewAgent))
        {
            return;
        }
        if self
            .picker
            .as_ref()
            .is_none_or(|p| p.mode != Mode::Theme && p.request != self.browser_request)
            || (self.browser_commands.is_none()
                && !matches!(&target, Target::Command(Action::CopyDiagnostics)))
            || !current(&self.browser_state, &target)
        {
            return;
        }
        if let Target::DirectNavigation(captured) = target {
            self.choose_direct_navigation(captured, window, cx);
            return;
        }
        if let Target::ForwardPort(port) = target {
            if self
                .picker
                .as_ref()
                .is_some_and(|p| p.mode == Mode::ForwardPort)
                && self.port_forwards.opening().is_none()
            {
                self.close_picker(window, cx);
                self.start_port_forward(port, cx);
            }
            return;
        }
        if let Target::StopForward(remote) = target {
            if self.port_forwards.stop(remote) {
                self.refresh_picker(cx);
            }
            cx.notify();
            return;
        }
        if let Target::Attention {
            scope,
            revision,
            key,
        } = &target
        {
            self.choose_attention(*scope, *revision, key, cx);
            return;
        }
        if let Target::FleetDisconnect(token) = &target {
            if self.disconnect_fleet_machine(self.browser_request, token, window, cx) {
                self.close_picker(window, cx);
            }
            return;
        }
        if let Target::FleetRetry(token) = &target {
            if self.retry_fleet_machine(self.browser_request, token, window, cx) {
                self.close_picker(window, cx);
            }
            return;
        }
        if let Target::PaneAction { captured, action } = &target {
            self.choose_pane_command(captured.as_ref(), *action, window, cx);
            return;
        }
        if let Target::NewPane {
            captured: Some(captured),
            kind,
            place,
        } = &target
        {
            self.choose_palette_new_pane(captured, *kind, *place, window, cx);
            return;
        }
        if let Target::FleetServer(Some(token)) = &target {
            if self
                .picker
                .as_ref()
                .is_some_and(|picker| matches!(picker.mode, Mode::Commands | Mode::Navigation))
            {
                self.open_fleet_server(self.browser_request, token, window, cx);
            }
            return;
        }
        if matches!(
            &target,
            Target::Command(
                Action::ToggleSidebar
                    | Action::DeveloperMode(_)
                    | Action::CursorMotion(_)
                    | Action::NewPaneAsks(_)
                    | Action::CopyDiagnostics
                    | Action::Shortcuts
                    | Action::Help
                    | Action::WhatsNew
                    | Action::Fonts
            )
        ) && (!self.marked.is_empty()
            || self.picker.as_ref().is_none_or(|p| {
                p.mode != Mode::Commands
                    || p.search.read(cx).is_composing()
                    || p.agent.is_some()
                    || p.edit.is_some()
                    || p.removal.is_some()
            }))
        {
            return;
        }
        if matches!(&target, Target::Command(Action::DeveloperMode(_)))
            && (!self.developer_mode.ready || self.developer_mode.saving)
            || matches!(&target, Target::Command(Action::CursorMotion(_)))
                && (!self.cursor_motion.ready || self.cursor_motion.saving)
        {
            return;
        }
        if let Target::Command(action) = target {
            self.close_picker(window, cx);
            match action {
                Action::CopyDiagnostics => self.copy_diagnostics(window, cx),
                Action::DeveloperMode(enabled) => {
                    self.set_developer_mode(enabled, cx);
                    self.open_picker_mode(Mode::Commands, window, cx);
                }
                Action::CursorMotion(enabled) => {
                    self.set_cursor_motion(enabled, cx);
                    self.open_picker_mode(Mode::Commands, window, cx);
                }
                Action::NewPaneAsks(ask) => {
                    self.set_new_pane_asks(ask, cx);
                    self.open_picker_mode(Mode::Commands, window, cx);
                }
                Action::Fonts => self.open_picker_mode(Mode::Font, window, cx),
                Action::Shortcuts => self.open_picker_mode(Mode::Reference, window, cx),
                Action::Help => self.open_picker_mode(Mode::Help, window, cx),
                Action::WhatsNew => self.open_picker_mode(Mode::WhatsNew, window, cx),
                Action::Welcome => self.open_welcome(window, cx),
                Action::About => self.open_about(window, cx),
                Action::ToggleSidebar => self.toggle_sidebar(cx),
                Action::SavedMachines => self.open_saved_machines(window, cx),
                Action::ManageMachines => self.open_machine_management(window, cx),
                Action::AddMachine => self.open_picker_mode(Mode::Machine, window, cx),
                Action::LocalMachine => self.select(Selection::Machine(None), window, cx),
                Action::Home => self.select(Selection::Home, window, cx),
                Action::Terminals => self.dispatch_application_tab(
                    self.browser_request,
                    super::workspace_chrome::ApplicationTab::Terminals,
                    window,
                    cx,
                ),
                Action::Sessions => self.open_picker(window, cx),
                Action::Appearance => self.open_theme_picker(window, cx),
                Action::Refresh => self.select(Selection::Refresh, window, cx),
                Action::PluginCommands => self.open_plugin_commands(window, cx),
                Action::ForwardPort => self.open_picker_mode(Mode::ForwardPort, window, cx),
            }
            return;
        }
        if let Target::MachineEdit { id, revision } = &target {
            self.begin_machine_edit(id, *revision, window, cx);
            return;
        }
        if let Target::MachineRemove { id, revision } = &target {
            self.begin_machine_removal(id, *revision, window, cx);
            return;
        }
        if let Target::MachineToggle {
            id,
            revision,
            enabled,
        } = target
        {
            let change = if enabled {
                browser::machines::Change::Enable { id }
            } else {
                browser::machines::Change::Disable { id }
            };
            if let Some(sender) = &self.browser_commands {
                let error = sender
                    .try_send(browser::Command::Machines {
                        request: self.browser_request,
                        operation: browser::machines::Operation::Mutate { revision, change },
                    })
                    .err()
                    .map(|_| "Machine change queue unavailable — try again");
                if let Some(picker) = &mut self.picker {
                    picker.error = error;
                }
                cx.notify();
            }
            return;
        }
        if let Target::Theme(id) = target {
            // Queueing is not a save acknowledgement; only publications update selection.
            if let Some(sender) = &self.browser_commands {
                let error = sender
                    .try_send(browser::Command::Theme { id })
                    .err()
                    .map(|_| "Theme command queue unavailable — try again");
                if let Some(picker) = &mut self.picker {
                    picker.error = error;
                }
                cx.notify();
            }
            return;
        }
        self.close_picker(window, cx);
        self.select(
            match target {
                Target::Machine { id, revision } => Selection::MachineProfile { id, revision },
                Target::Session(id) => Selection::Session(id),
                Target::FleetSession {
                    selection,
                    session_id,
                } => Selection::FleetSession {
                    selection,
                    session_id,
                },
                Target::Pane(id) => Selection::Pane(id),
                Target::DirectNavigation(_)
                | Target::Font(_)
                | Target::FleetServer(_)
                | Target::PaneAction { .. }
                | Target::NewPane { .. }
                | Target::Attention { .. }
                | Target::Theme(_)
                | Target::Command(_)
                | Target::MachineToggle { .. }
                | Target::MachineRemove { .. }
                | Target::MachineEdit { .. }
                | Target::FleetRetry(_)
                | Target::FleetDisconnect(_)
                | Target::Plugin(_)
                | Target::ForwardPort(_)
                | Target::StopForward(_) => return,
            },
            window,
            cx,
        );
    }
}
#[cfg(test)]
mod tests;
