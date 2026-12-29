//! Bounded browser state and commands. All pipe I/O runs off the UI thread.
use super::{Error, decode};
#[path = "browser_fleet.rs"]
pub(super) mod fleet;
#[path = "home_agents.rs"]
pub(super) mod home_agents;
#[path = "browser_local_session.rs"]
pub(super) mod local_session;
#[path = "browser_local_setup.rs"]
pub(super) mod local_setup;
#[path = "browser_machines.rs"]
pub(super) mod machines;
#[path = "browser_remote_session.rs"]
pub(super) mod remote_session;
use super::display_frame::DisplayFrame;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Read, Write},
    sync::{Arc, Mutex, mpsc},
};

/// Why the last try to reach a saved machine failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SshFailure {
    /// The machine's saved id.
    pub machine: String,
    /// The app's own sentence: what happened and what to do.
    pub words: &'static str,
    /// ssh's one-line reason (`herdr_client::tmux_ssh::Said`).
    pub said: Option<String>,
    /// ssh's last lines and the end of the machine's log
    /// (`herdr_client::tmux_ssh::Notice`), redacted.
    pub details: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Choice {
    pub pane_count: Option<u64>,
    pub id: String,
    pub label: String,
    pub window_id: Option<String>,
    pub window_label: Option<String>,
    /// #806: the pane count of a session's largest window, which decides
    /// whether it opens (a stream carries one window). `None` when unknown.
    #[serde(default)]
    pub largest_window: Option<u64>,
    #[serde(default)]
    pub browser_icon: Option<String>,
    /// Where the daemon's pane name came from. A pane named after its process
    /// is the program running there (#746: the sidebar's pane icons).
    #[serde(default)]
    pub display_name_source: Option<NameSource>,
}
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum NameSource {
    Manual,
    Agent,
    Process,
    Title,
    Generated,
}
/// The most panes the native app streams for one session: the stream client's
/// own limit, which mirrors `PANE_STREAM_MAX_PANES` in
/// packages/contracts/src/pane-stream.ts (the daemon enforces it at issue).
pub(super) const NATIVE_STREAM_MAX_PANES: u64 = herdr_client::tmux_stream::MAX_PANES as u64;
/// What a session row says after its pane count when the native app cannot
/// open that session.
pub(super) const TOO_MANY_PANES: &str = "too many";
/// What a session row adds when some window of it is too large to open, but
/// the session may still open on another window (#806).
pub(super) const WINDOW_TOO_LARGE: &str = "a window has more than 24 panes";
/// Whether Home refuses a session. Without window streams the whole session
/// must fit. A daemon that streams one window at a time (#806) reports the
/// largest window: when it fits, every window does; when it holds every pane,
/// no window fits. Otherwise another window may fit, and the open decides
/// from the session's windows.
pub(super) fn too_many_panes(pane_count: u64, largest_window: Option<u64>) -> bool {
    match largest_window.filter(|count| *count > 0) {
        None => pane_count > NATIVE_STREAM_MAX_PANES,
        Some(largest) => largest > NATIVE_STREAM_MAX_PANES && largest >= pane_count,
    }
}
/// Whether a session Home opens has a window too large to show (#806).
pub(super) fn window_too_large(pane_count: u64, largest_window: Option<u64>) -> bool {
    !too_many_panes(pane_count, largest_window)
        && largest_window.is_some_and(|largest| largest > NATIVE_STREAM_MAX_PANES)
}
impl Choice {
    /// A pane nothing has named yet (#1013). It reads "Pane": its id is for
    /// routing and is never shown.
    pub(super) fn unnamed_pane(id: String) -> Self {
        Self {
            id,
            label: "Pane".into(),
            pane_count: None,
            window_id: None,
            window_label: None,
            largest_window: None,
            browser_icon: None,
            display_name_source: None,
        }
    }
    pub(super) fn pane_count_label(&self) -> Option<String> {
        self.pane_count.map(|count| {
            let panes = format!("{count} {}", if count == 1 { "pane" } else { "panes" });
            if too_many_panes(count, self.largest_window) {
                format!("{panes} · {TOO_MANY_PANES}")
            } else if window_too_large(count, self.largest_window) {
                format!("{panes} · {WINDOW_TOO_LARGE}")
            } else {
                panes
            }
        })
    }
}
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Surface {
    #[default]
    Home,
    Workspace,
}
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum HomePhase {
    Loading,
    #[default]
    Live,
    Unavailable,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Home {
    phase: HomePhase,
}
#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct PaneActions {
    pub token: String,
    pub id: String,
    pub zoomed: bool,
}
#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum CreatePhase {
    Idle,
    Pending,
    Failed,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateSession {
    pub phase: CreatePhase,
    pub error: Option<String>,
    pub revision: u64,
}
/// One split's outcome. `nonce` is fresh per outcome, so a hold tells this
/// split's answer from an earlier one still in the state.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct PaneSplit {
    pub nonce: uuid::Uuid,
    /// The pane the split created; `None` when it was not applied.
    pub created: Option<String>,
}
#[derive(Clone, Default)]
pub(super) struct State {
    pub browser_controls:
        std::collections::BTreeMap<String, herdr_client::tmux_daemon::BrowserState>,
    /// Worker-owned: last good controls kept after a failed read, or a click that was lost.
    pub browser_marks: std::collections::BTreeMap<String, super::browser_toolbar::Mark>,
    /// Reader panes (#756) by pane id, with the file name the layout gives.
    pub reader_panes: std::collections::BTreeMap<String, String>,
    /// Panes the layout calls a plain terminal browser (#718, capability
    /// 123): no header controls, and the header says so.
    pub plain_browsers: std::collections::BTreeSet<String>,
    /// Chat panes (#895, capability 125) by pane id, with the chat each
    /// shows. The chat panel paints over them.
    pub chat_panes: std::collections::BTreeMap<String, herdr_client::tmux_topology::ChatBadge>,
    /// The open workspace, when the window's daemon runs agent chats: New
    /// chat is offered, and names its pane in this workspace (#922).
    pub chat_workspace: Option<String>,
    /// View-owned: panes the app just split that show the new-pane picker
    /// (#922), with the text typed before it appeared. Workers never publish it.
    pub new_panes: std::collections::BTreeMap<String, super::new_pane::Seed>,
    pub readers: std::collections::BTreeMap<String, Arc<super::reader::Published>>,
    /// View-owned click awaiting the next observation; workers never publish it.
    pub browser_pending: Option<super::browser_toolbar::Pending>,
    pub renderer_probe_scope: Option<super::renderer_probe::Scope>,
    pub diagnostics: Option<super::diagnostics::Versions>,
    /// The connected service's version, known without a terminal (#831).
    pub service_version: Option<String>,
    pub native_diagnostics: Option<super::browser_native_editor::Diagnostics>,
    pub pointer_modes: Option<decode::PointerModes>,
    pub local_setup: Option<local_setup::Setup>,
    /// This Mac's background service while Home is stopped, for the setup
    /// guide.
    pub service: local_setup::ServiceSeen,
    pub local_session_create: Option<local_session::Capability>,
    pub remote_session: Option<remote_session::RemoteSession>,
    pub machines: Option<machines::Registry>,
    pub fleet: Option<fleet::Fleet>,
    pub selected_server: Option<fleet::SelectedServer>,
    pub split_layout: Option<super::divider::canonical::Layout>,
    pub split_gesture: Option<super::divider::canonical::Ack>,
    pub resize_gesture_supported: bool,
    pub resize_gesture: Option<super::divider::gesture::Ack>,
    pub workspace_fleet_agents: Option<super::workspace_fleet_agents::Publication>,
    pub workspace_fleet_agent_rejected: Option<super::workspace_fleet_agents::Rejected>,
    pub workspace_agents: Option<home_agents::WorkspaceRoster>,
    pub home_agents: Option<home_agents::Roster>,
    pub home_agent_filter: Option<super::home::machine_filter::Capability>,
    pub home_agent_recovery: Option<super::home::recovery::Capability>,
    pub session_tabs: Option<super::session_tabs::Publication>,
    pub session_tab_result: Option<super::session_tabs::Result>,
    pub session_history: Option<super::session_history::Capability>,
    pub session_history_rejected: Option<super::session_history::Rejected>,
    pub palette_supported: bool,
    pub palette_selection_rejected: Option<super::picker::attention::Rejected>,
    pub palette_agents: Option<super::picker::attention::Publication>,
    pub attention_supported: bool,
    pub attention_selection_rejected: Option<super::picker::attention::Rejected>,
    pub attention_agents: Option<super::picker::attention::Publication>,
    pub create_session: Option<CreateSession>,
    pub session_rename: Option<SessionRename>,
    pub session_notice: Option<SessionNotice>,
    /// Something that isn't this app has the shown session open too.
    pub open_elsewhere: bool,
    pub pane_actions: Option<PaneActions>,
    pub resize_token: Option<String>,
    pub surface: Surface,
    pub home_phase: HomePhase,
    pub appearance: Option<super::appearance::Appearance>,
    pub selection_identity: Option<String>,
    pub input_targets: Vec<super::pending_input::Target>,
    /// Native lifecycle identity only; never permission to dispatch input.
    pub native_focus_target: Option<super::pending_input::Target>,
    pub input_target_rejected: bool,
    pub copy_region: Option<super::copy::Region>,
    pub regions: Vec<super::hit_regions::Region>,
    pub native_content_regions: Vec<super::hit_regions::Region>,
    pub request: u64,
    pub input_ready: bool,
    pub retained_preview: bool,
    /// The pane of another window that was chosen, while `retained_preview`
    /// keeps the old window up. Shown as selected; never an input target.
    pub switching_to: Option<String>,
    /// #1022: the new window's pane, once its stream takes input and only
    /// the window's size is awaited: keys are held for it, none is sent.
    pub fitting: Option<String>,
    /// #1022: the agents and chats to draw while the old window is up.
    pub still: Option<Box<still::Still>>,
    /// `Some(attempt)` while the stream is being re-established; the last frame
    /// stays on screen, read-only, with the attempt count and a Retry button.
    pub reconnect_attempt: Option<u32>,
    /// #872: the daemon's last close of the stream was a hold, while
    /// reconnecting. Read-only for the view's countdown.
    pub pane_held: Option<PaneHeld>,
    /// Keys typed just before the drop were not delivered. Keys typed after
    /// them are then refused, never held: they must not run alone.
    pub reconnect_keys_lost: bool,
    /// A window shown again waits (briefly) for its hidden panes' fresh state:
    /// keys typed meanwhile are held for the pane selected after it.
    pub reveal_hold: bool,
    /// The Mac woke or the network changed, and the stream's link is being
    /// probed: keys typed meanwhile are held, not sent into a link that may
    /// be dead (`pending_input/reconnect.rs`). Worker-owned.
    pub link_probe: bool,
    /// Home stopped on a failure that won't recover by itself; `status` says why.
    pub home_fault: bool,
    /// Agent rows and pills are last known: their link dropped, or the one
    /// re-read after it hasn't finished. Worker-owned; the view decides how
    /// long a drop must last before it shows (quiet reconnect).
    pub agents_last_known: bool,
    /// What only the user can fix, shown at once (r3).
    pub act: Option<super::connection::Act>,
    /// The last split's outcome, for keys held since its click
    /// (pending_input/split.rs). Worker-owned.
    pub pane_split: Option<PaneSplit>,
    /// #806: the session is streamed one window at a time, so a pane of
    /// another window re-issues the stream (pending_input/window_switch.rs).
    /// Worker-owned.
    pub window_stream: bool,
    /// Home is live, but the session the user chose has too many panes to
    /// open; this names it and says what to do instead.
    pub home_notice: Option<String>,
    /// ssh's own reason the selected saved machine could not be reached,
    /// for the setup guide's Machines step. Worker-owned.
    pub ssh_failure: Option<SshFailure>,
    /// The different machine that answered for the selected one (#937), which
    /// only the user may choose. Worker-owned.
    pub other_machine: Option<super::other_machine::OtherMachine>,
    /// Panes whose source the daemon closed; their headers say so (#701, #702).
    pub unavailable_panes: Vec<String>,
    /// Capability 126: faulted panes and their header notes.
    pub faulted_panes: Vec<(String, String)>,
    pub native_frame_scope: Option<super::browser_native_preview::Route>,
    pub native_retained_preview: Option<super::browser_native_preview::Route>,
    pub history_offset: u32,
    pub presence_revision: u64,
    pub sessions: Vec<Choice>,
    pub panes: Vec<Choice>,
    pub session_catalog_complete: bool,
    pub preferred_pane: Option<String>,
    pub selected_session: Option<String>,
    pub selected_pane: Option<String>,
    pub status: String,
    pub frame: Option<DisplayFrame>,
    /// Kitty graphics placements in frame cells.
    pub graphics: Vec<super::kitty_graphics::Placement>,
    /// A pane on screen shows placeholder cells for an image the daemon no
    /// longer holds, as after a daemon restart (group H).
    pub images_lost: bool,
    /// The machine and session a remote copy must come from. Worker-owned.
    pub remote_copy: super::remote_copy::Scope,
    /// Prepared only by native transport; pipe publications cannot supply storage.
    #[cfg(target_os = "macos")]
    pub native_surfaces: Option<(DisplayFrame, Vec<crate::tmux_native_surface::Paint>)>,
}
impl State {
    /// The pane to show as selected: the one just chosen in another window,
    /// while the old window is still up, else the selected one. For what is
    /// shown and for choosing the next window; never for input.
    pub fn chosen_pane(&self) -> Option<&str> {
        self.switching_to
            .as_deref()
            .or(self.selected_pane.as_deref())
    }
    /// Browser chrome belongs to the visible window, independently of keyboard focus.
    pub(super) fn browser_pane_visible(&self, pane: &str) -> bool {
        let Some(selected) = self
            .panes
            .iter()
            .find(|p| Some(&p.id) == self.selected_pane.as_ref())
        else {
            return false;
        };
        self.panes.iter().any(|p| {
            p.id == pane
                && (p.id == selected.id
                    || (p.window_id.is_some() && p.window_id == selected.window_id))
        })
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Publication {
    diagnostics: Option<super::diagnostics::Versions>,
    native_diagnostics: Option<super::browser_native_editor::Diagnostics>,
    local_setup: Option<local_setup::Setup>,
    local_session_create: Option<local_session::Capability>,
    fleet: Option<fleet::Fleet>,
    selected_server: Option<fleet::SelectedServer>,
    machines: Option<machines::Registry>,
    split_layout: Option<super::divider::canonical::Layout>,
    split_gesture: Option<super::divider::canonical::Ack>,
    #[serde(default)]
    resize_gesture_supported: bool,
    resize_gesture: Option<super::divider::gesture::Ack>,
    workspace_fleet_agents: Option<super::workspace_fleet_agents::Publication>,
    workspace_fleet_agent_rejected: Option<super::workspace_fleet_agents::Rejected>,
    workspace_agents: Option<home_agents::WorkspaceRoster>,
    home_agents: Option<home_agents::Roster>,
    home_agent_filter: Option<super::home::machine_filter::Capability>,
    home_agent_recovery: Option<super::home::recovery::Capability>,
    session_tabs: Option<super::session_tabs::Publication>,
    session_tab_result: Option<super::session_tabs::Result>,
    session_history: Option<super::session_history::Capability>,
    session_history_rejected: Option<super::session_history::Rejected>,
    #[serde(default)]
    palette_supported: bool,
    palette_selection_rejected: Option<super::picker::attention::Rejected>,
    palette_agents: Option<super::picker::attention::Publication>,
    #[serde(default)]
    attention_supported: bool,
    attention_selection_rejected: Option<super::picker::attention::Rejected>,
    attention_agents: Option<super::picker::attention::Publication>,
    create_session: Option<CreateSession>,
    pane_actions: Option<PaneActions>,
    resize_token: Option<String>,
    surface: Option<Surface>,
    home: Option<Home>,
    #[serde(default)]
    appearance: Option<super::appearance::Appearance>,
    #[serde(default)]
    copy_region: Option<super::copy::Region>,
    #[serde(default)]
    selection_identity: Option<String>,
    input_targets: Option<Vec<super::pending_input::Target>>,
    #[serde(default)]
    input_target_rejected: bool,
    #[serde(default)]
    regions: Vec<super::hit_regions::Region>,
    version: u8,
    connection: String,
    sequence: u64,
    request: u64,
    input_ready: bool,
    #[serde(default)]
    history_offset: u32,
    #[serde(default)]
    presence_revision: u64,
    sessions: Vec<Choice>,
    panes: Vec<Choice>,
    #[serde(default)]
    session_catalog_complete: bool,
    preferred_pane: Option<String>,
    selected_session: Option<String>,
    selected_pane: Option<String>,
    status: String,
    // Compatibility null field only; non-null terminal payloads are rejected before decode.
    snapshot: Option<Box<serde_json::value::RawValue>>,
    retained_preview: Option<Box<serde_json::value::RawValue>>,
    native_frame_scope: Option<super::browser_native_preview::Route>,
    native_retained_preview: Option<super::browser_native_preview::Route>,
    #[serde(default)]
    graphics: Vec<super::kitty_graphics::Placement>,
}
#[path = "browser_commands.rs"]
mod commands;
pub(super) use commands::{
    Cause, Command, NewSessionFrom, PaneHeld, RenamePhase, SessionNotice, SessionRename,
};
#[path = "browser_mailbox.rs"]
mod mailbox;
pub(super) use mailbox::{MailboxSlot, tick_or_publication};
pub(super) type Mailbox = Arc<MailboxSlot>;
pub(super) struct Bridge {
    pub mailbox: Mailbox,
    pub commands: mpsc::SyncSender<Command>,
    /// Whether a lost stream keeps its last frame on screen while the catalog
    /// reconnects (#702). Only the native catalog ends such a hold. Read by
    /// tests that pin which entry point holds frames.
    #[cfg_attr(not(test), allow(dead_code))]
    pub holds_frames: bool,
}
impl Bridge {
    /// `holds_frames` is the hold the terminal loop actually runs with.
    pub(super) fn new(
        mailbox: Mailbox,
        commands: mpsc::SyncSender<Command>,
        holds_frames: bool,
    ) -> Self {
        Self {
            mailbox,
            commands,
            holds_frames,
        }
    }
}
#[derive(Default)]
struct Reader {
    connection: Option<String>,
    sequence: u64,
    request: u64,
}
impl Reader {
    fn accept(&mut self, line: &[u8]) -> Result<State, Error> {
        self.accept_publication(serde_json::from_slice(line)?)
    }
    fn accept_publication(&mut self, p: Publication) -> Result<State, Error> {
        if p.snapshot.is_some()
            || p.retained_preview.is_some()
            || p.input_ready
            || !p.graphics.is_empty()
            || !p.regions.is_empty()
            || p.copy_region.is_some()
            || p.selection_identity.is_some()
            || p.pane_actions.is_some()
            || p.resize_token.is_some()
            || p.split_layout.is_some()
            || p.split_gesture.is_some()
            || p.resize_gesture.is_some()
            || p.resize_gesture_supported
            || p.input_targets
                .as_ref()
                .is_some_and(|targets| !targets.is_empty())
            || p.history_offset != 0
        {
            return Err(Error::Invalid("broker terminal payload is unsupported"));
        }
        if p.native_diagnostics.as_ref().is_some_and(|d| {
            !d.valid()
                || d.request != p.request
                || p.surface != Some(Surface::Workspace)
                || p.selected_pane.as_deref() != Some(d.pane.as_str())
        }) {
            return Err(Error::Invalid("invalid native diagnostics"));
        }
        if p.native_frame_scope
            .iter()
            .chain(p.native_retained_preview.iter())
            .any(|r| !r.valid())
        {
            return Err(Error::Invalid("invalid native preview proof"));
        }
        let surface = p.surface.unwrap_or(if p.selected_session.is_some() {
            Surface::Workspace
        } else {
            Surface::Home
        });
        if p.local_setup.is_some() && surface != Surface::Home {
            return Err(Error::Invalid("Local setup requires Home"));
        }
        local_session::validate(&p, surface)?;
        let retained_preview = p.retained_preview.is_some();
        super::pending_input::validate_targets(p.input_targets.as_deref().unwrap_or(&[]))?;
        if p.selection_identity.as_ref().is_some_and(|identity| {
            identity.len() != 64
                || !identity
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || surface != Surface::Workspace
                || retained_preview
                || p.snapshot.is_none()
                || p.selected_pane.is_none()
                || p.copy_region.is_none()
        }) {
            return Err(Error::Invalid("Invalid selection identity"));
        }
        if p.diagnostics.is_some()
            && (surface != Surface::Workspace
                || !p.input_ready
                || retained_preview
                || p.snapshot.is_none())
        {
            return Err(Error::Invalid(
                "Diagnostic versions require current live workspace",
            ));
        }
        if retained_preview
            && (surface != Surface::Workspace
                || p.snapshot.is_some()
                || p.input_ready
                || p.selected_pane.is_some()
                || p.history_offset != 0
                || p.copy_region.is_some()
                || !p.regions.is_empty()
                || p.resize_token.is_some()
                || p.split_layout.is_some()
                || p.split_gesture.is_some()
                || p.resize_gesture.is_some()
                || p.pane_actions.is_some())
        {
            return Err(Error::Invalid(
                "Retained preview contains terminal authority",
            ));
        }
        if p.selected_server.as_ref().is_some_and(|selected| {
            surface != Surface::Home || p.fleet.as_ref().is_none_or(|fleet| !selected.valid(fleet))
        }) {
            return Err(Error::Invalid("Invalid selected server"));
        }
        if p.home_agent_recovery.as_ref().is_some_and(|c| {
            surface != Surface::Home
                || p.fleet.is_none()
                || c.revision == 0
                || c.revision > 9_007_199_254_740_991
                || p.home_agents
                    .as_ref()
                    .is_none_or(|r| r.revision != c.revision)
        }) {
            return Err(Error::Invalid("Invalid Home agent recovery"));
        }
        if p.home_agent_filter.as_ref().is_some_and(|c| {
            surface != Surface::Home
                || c.revision == 0
                || c.revision > 9_007_199_254_740_991
                || p.home_agents
                    .as_ref()
                    .is_none_or(|r| r.revision != c.revision)
                || p.fleet.as_ref().is_none_or(|f| {
                    c.machine_id
                        .as_ref()
                        .is_some_and(|id| !f.groups.iter().any(|g| &g.id == id))
                })
        }) {
            return Err(Error::Invalid("Invalid Home agent filter"));
        }
        // Home is a detached catalog, never a hidden terminal authority owner.
        if surface == Surface::Home
            && (p.selected_session.is_some()
                || p.selected_pane.is_some()
                || !p.panes.is_empty()
                || p.snapshot.is_some()
                || p.input_ready
                || p.split_layout.is_some()
                || p.split_gesture.is_some()
                || p.resize_token.is_some()
                || p.pane_actions.is_some()
                || p.copy_region.is_some()
                || !p.regions.is_empty())
        {
            return Err(Error::Invalid("Home contains terminal state"));
        }
        if p.pane_actions.as_ref().is_some_and(|a| {
            a.token.len() != 36
                || uuid::Uuid::parse_str(&a.token).is_err()
                || Some(&a.id) != p.selected_pane.as_ref()
                || !p.input_ready
                || p.snapshot.is_none()
                || p.selected_session.is_none()
                || !p.panes.iter().any(|pane| pane.id == a.id)
        }) {
            return Err(Error::Invalid("Invalid pane actions"));
        }
        if p.split_gesture.as_ref().is_some_and(|a| !a.valid()) {
            return Err(Error::Invalid("Invalid split gesture"));
        }
        if p.resize_gesture.as_ref().is_some_and(|a| !a.valid()) {
            return Err(Error::Invalid("Invalid resize gesture"));
        }
        if p.resize_token
            .as_ref()
            .is_some_and(|token| token.len() != 36 || uuid::Uuid::parse_str(token).is_err())
            || p.machines.as_ref().is_some_and(|m| !m.valid())
            || p.fleet.as_ref().is_some_and(|f| !f.valid())
            || p.appearance.as_ref().is_some_and(|a| !a.valid())
            || p.home_agents.as_ref().is_some_and(|r| !r.valid())
            || p.workspace_fleet_agents.as_ref().is_some_and(|r| {
                !r.valid() || r.request != p.request || p.surface != Some(Surface::Workspace)
            })
            || p.workspace_fleet_agent_rejected
                .as_ref()
                .is_some_and(|r| !r.valid() || r.from_request != p.request)
            || p.session_tabs
                .as_ref()
                .is_some_and(|t| !t.valid() || t.request != p.request)
            || p.session_tab_result
                .as_ref()
                .is_some_and(|r| !r.valid() || r.from_request != p.request)
            || p.session_history.as_ref().is_some_and(|h| !h.valid())
            || p.session_history_rejected
                .as_ref()
                .is_some_and(|h| !h.valid() || h.from_request != p.request)
            || p.palette_agents.as_ref().is_some_and(|r| !r.valid())
            || p.palette_selection_rejected
                .as_ref()
                .is_some_and(|r| !r.valid())
            || p.attention_agents.as_ref().is_some_and(|r| !r.valid())
            || p.attention_selection_rejected
                .as_ref()
                .is_some_and(|r| !r.valid())
            || p.workspace_agents.as_ref().is_some_and(|r| {
                !r.valid()
                    || surface != Surface::Workspace
                    || Some(&r.session_id) != p.selected_session.as_ref()
            })
            || p.version != 1
            || p.connection.is_empty()
            || p.connection.len() > 128
            || self.connection.as_ref().is_some_and(|c| *c != p.connection)
            || p.sequence <= self.sequence
            || p.request < self.request
            || p.request > 9_007_199_254_740_991
            || p.create_session
                .as_ref()
                .and_then(|state| state.error.as_ref())
                .is_some_and(|error| error.len() > 256 || error.chars().any(char::is_control))
            || p.create_session
                .as_ref()
                .is_some_and(|state| state.revision > 9_007_199_254_740_991)
            || p.status.len() > 256
            || !valid_choices(&p.sessions)
            || !valid_choices(&p.panes)
            || p.selected_session
                .as_ref()
                .is_some_and(|id| !p.sessions.iter().any(|s| &s.id == id))
            || p.selected_pane
                .as_ref()
                .is_some_and(|id| !p.panes.iter().any(|s| &s.id == id))
            || p.preferred_pane.as_ref().is_some_and(|id| {
                !p.session_catalog_complete
                    || surface != Surface::Workspace
                    || p.selected_session.is_none()
                    || p.selected_pane.is_some()
                    || p.snapshot.is_some()
                    || p.input_ready
                    || !p
                        .panes
                        .iter()
                        .any(|pane| &pane.id == id && pane.window_id.is_some())
            })
            || (p.snapshot.is_some() && p.selected_pane.is_none())
        {
            return Err(Error::Invalid("invalid browser state"));
        }
        if p.history_offset > 1000
            || (p.history_offset > 0
                && (p.snapshot.is_none()
                    || p.selected_pane.is_none()
                    || p.input_ready
                    || surface != Surface::Workspace))
        {
            return Err(Error::Invalid("invalid history offset"));
        }
        self.connection = Some(p.connection);
        self.sequence = p.sequence;
        self.request = p.request;
        Ok(State {
            browser_controls: Default::default(),
            browser_marks: Default::default(),
            reader_panes: Default::default(),
            plain_browsers: Default::default(),
            chat_panes: Default::default(),
            chat_workspace: None,
            new_panes: Default::default(),
            readers: Default::default(),
            browser_pending: None,
            diagnostics: p.diagnostics,
            service_version: None,
            native_diagnostics: p.native_diagnostics,
            pointer_modes: None,
            local_setup: p.local_setup,
            service: Default::default(),
            local_session_create: p.local_session_create,
            remote_session: None,
            machines: p.machines,
            fleet: p.fleet,
            selected_server: p.selected_server,
            session_rename: None,
            session_notice: None,
            open_elsewhere: false,
            split_layout: p.split_layout,
            split_gesture: p.split_gesture,
            resize_gesture_supported: p.resize_gesture_supported,
            resize_gesture: p.resize_gesture,
            workspace_agents: p.workspace_agents,
            home_agents: p.home_agents,
            home_agent_filter: p.home_agent_filter,
            home_agent_recovery: p.home_agent_recovery,
            palette_supported: p.palette_supported,
            workspace_fleet_agents: p.workspace_fleet_agents,
            workspace_fleet_agent_rejected: p.workspace_fleet_agent_rejected,
            session_tabs: p.session_tabs,
            session_tab_result: p.session_tab_result,
            session_history: p.session_history,
            session_history_rejected: p.session_history_rejected,
            palette_selection_rejected: p.palette_selection_rejected,
            palette_agents: p.palette_agents,
            attention_supported: p.attention_supported,
            attention_selection_rejected: p.attention_selection_rejected,
            attention_agents: p.attention_agents,
            create_session: p.create_session,
            pane_actions: p.pane_actions,
            resize_token: p.resize_token,
            surface,
            home_phase: p.home.map_or(HomePhase::Live, |home| home.phase),
            appearance: p.appearance,
            selection_identity: p.selection_identity,
            input_targets: p.input_targets.unwrap_or_default(),
            native_focus_target: None,
            renderer_probe_scope: None,
            input_target_rejected: p.input_target_rejected,
            copy_region: p.copy_region,
            regions: p.regions,
            native_content_regions: Vec::new(),
            request: p.request,
            input_ready: p.input_ready,
            retained_preview,
            switching_to: None,
            fitting: None,
            still: None,
            reconnect_attempt: None,
            pane_held: None,
            reconnect_keys_lost: false,
            reveal_hold: false,
            link_probe: false,
            home_fault: false,
            agents_last_known: false,
            act: None,
            pane_split: None,
            window_stream: false,
            home_notice: None,
            ssh_failure: None,
            other_machine: None,
            unavailable_panes: Vec::new(),
            faulted_panes: Vec::new(),
            native_frame_scope: p.native_frame_scope,
            native_retained_preview: p.native_retained_preview,
            history_offset: p.history_offset,
            presence_revision: p.presence_revision,
            sessions: p.sessions,
            panes: p.panes,
            session_catalog_complete: p.session_catalog_complete,
            preferred_pane: p.preferred_pane,
            selected_session: p.selected_session,
            selected_pane: p.selected_pane,
            status: p.status,
            frame: None,
            graphics: p.graphics,
            // The development bridge does not report lost images.
            images_lost: false,
            remote_copy: super::remote_copy::Scope::default(),
            #[cfg(target_os = "macos")]
            native_surfaces: None,
        })
    }
}
fn valid_choices(choices: &[Choice]) -> bool {
    let mut ids = std::collections::HashSet::new();
    choices.len() <= 512
        && choices.iter().all(|c| {
            !c.id.is_empty()
                && c.id.len() <= 512
                && c.pane_count
                    .is_none_or(|count| count <= 9_007_199_254_740_991)
                && c.label.len() <= 512
                && !c.label.chars().any(char::is_control)
                && c.window_id.as_ref().is_none_or(|v| {
                    !v.is_empty() && v.len() <= 512 && !v.chars().any(char::is_control)
                })
                && c.window_label
                    .as_ref()
                    .is_none_or(|v| v.len() <= 512 && !v.chars().any(char::is_control))
                && ids.insert(&c.id)
        })
}
// Never include the untrusted publication or serde error text in logs.
fn rejection_reason(error: &Error) -> &'static str {
    match error {
        Error::Invalid(reason) => reason,
        Error::Json(_) => "invalid JSON or schema",
        Error::TooLarge => "snapshot exceeds size limit",
        Error::Io(_) => "snapshot read failed",
        Error::Arguments => "invalid snapshot arguments",
        Error::NativeCatalog(_) => "native catalog worker failed",
        Error::NativeOwner(_) => "native SSH owner shutdown failed",
        Error::HelperRuntimeMissing(_) => "legacy helper runtime missing",
        #[cfg(unix)]
        Error::NativeFleet(_) => "native fleet ownership failed",
    }
}

#[path = "browser_native_transport.rs"]
mod native_transport;
#[path = "browser_still.rs"]
pub(super) mod still;
/// The terminal loop's admission of one command into its queue, for tests
/// of what the view sends it.
#[cfg(test)]
pub(super) use native_transport::active::admit as loop_admits;
#[path = "browser_transport.rs"]
mod transport;
pub(super) use native_transport::{NativeOwner, start_io, start_local};
pub(super) use transport::start;

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "browser_history_tests.rs"]
mod history_tests;

#[cfg(test)]
#[path = "browser_home_tests.rs"]
mod home_tests;

#[cfg(test)]
#[path = "browser_session_tests.rs"]
mod session_tests;

#[cfg(test)]
#[path = "browser_machine_tests.rs"]
mod machine_tests;

#[cfg(test)]
#[path = "browser_fleet_tests.rs"]
mod fleet_tests;

#[cfg(test)]
#[path = "browser_fleet_retry_tests.rs"]
mod fleet_retry_tests;

#[cfg(test)]
#[path = "browser_fleet_disconnect_tests.rs"]
mod fleet_disconnect_tests;

#[cfg(test)]
#[path = "browser_fleet_server_tests.rs"]
mod fleet_server_tests;

#[cfg(test)]
#[path = "browser_palette_tests.rs"]
mod palette_tests;

#[cfg(test)]
#[path = "browser_session_history_tests.rs"]
mod session_history_tests;

#[cfg(test)]
#[path = "browser_workspace_fleet_tests.rs"]
mod workspace_fleet_tests;

#[cfg(test)]
#[path = "browser_session_tabs_tests.rs"]
mod session_tabs_tests;

#[cfg(test)]
#[path = "browser_retained_preview_tests.rs"]
mod retained_preview_tests;

#[cfg(test)]
#[path = "browser_local_setup_tests.rs"]
mod local_setup_tests;

#[cfg(test)]
#[path = "browser_selection_identity_tests.rs"]
mod selection_identity_tests;

#[cfg(test)]
pub(super) fn fixture_state(bytes: &[u8]) -> Result<State, Error> {
    // Static link-click fixture adapter, deliberately separate from the production broker Reader.
    let publication: Publication = serde_json::from_slice(bytes)?;
    let snapshot = publication
        .snapshot
        .as_ref()
        .ok_or(Error::Invalid("static fixture missing frame"))?;
    let (frame, modes) = decode::live_frame(snapshot.get().as_bytes())?;
    let mut metadata: serde_json::Value = serde_json::from_slice(bytes)?;
    for field in [
        "snapshot",
        "retainedPreview",
        "copyRegion",
        "selectionIdentity",
        "paneActions",
        "resizeToken",
        "splitLayout",
        "splitGesture",
        "resizeGesture",
        "diagnostics",
    ] {
        metadata[field] = serde_json::Value::Null;
    }
    metadata["inputReady"] = false.into();
    metadata["resizeGestureSupported"] = false.into();
    metadata["historyOffset"] = 0.into();
    for field in ["inputTargets", "regions", "graphics"] {
        metadata[field] = serde_json::json!([]);
    }
    let mut state = Reader::default().accept(&serde_json::to_vec(&metadata)?)?;
    state.frame = Some(DisplayFrame::from(Arc::new(frame)));
    state.pointer_modes = modes;
    state.input_ready = publication.input_ready;
    state.input_targets = publication.input_targets.unwrap_or_default();
    state.copy_region = publication.copy_region;
    state.regions = publication.regions;
    state.native_content_regions.clear();
    state.selection_identity = publication.selection_identity;
    Ok(state)
}

#[cfg(test)]
#[path = "browser_frame_tests.rs"]
mod frame_tests;

#[cfg(feature = "integration-test")]
pub(super) fn start_journey(
    input: impl Read + Send + 'static,
    output: impl Write + Send + 'static,
) -> Bridge {
    start_io(
        Default::default(),
        || BufReader::new(input),
        || output,
        false,
    )
}

#[cfg(unix)]
pub(super) use native_transport::start_remote;
