//! The chat pane's view model: plain data that S4's item store fills, and the
//! pure decisions the view makes from it (#895 owner decisions, 30 Nov 2026).
//! Nothing here knows GPUI beyond `Pixels`, so tests read it without a window.
use gpui::Pixels;
use herdr_client::tmux_daemon::SavingReason;
use std::time::Duration;

/// Below this pane width the agent, machine and login row folds into one
/// compact menu (#895 decision 3).
pub(crate) const COMPACT_BELOW: f32 = 620.;
/// Below this pane width the composer's buttons keep only their icon, with
/// the label in a tooltip, and the hint beside them goes (#929 C2).
pub(crate) const NARROW_BELOW: f32 = 440.;
/// The idle hint: none while the composer takes no pictures (`IMAGE_INPUT`).
const PASTE_HINT: &str = match super::composer::IMAGE_INPUT {
    true => "Paste or drop images",
    false => "",
};
/// The longest title taken from the first message, in characters.
const TITLE_MAX: usize = 60;
/// A chat's name until its first message is sent (#895 decision 11).
pub(crate) const UNTITLED: &str = "New chat";

/// Everything the pane draws. S4's store builds one per change.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ViewModel {
    pub agent: Agent,
    /// The title the agent sent, if any.
    pub title: Option<String>,
    pub machine: Machine,
    /// How many machines the app is connected to, this Mac included.
    pub machines_connected: usize,
    /// The login label the agent reports, plan named ("Claude Max subscription").
    pub login: Option<String>,
    /// Context used, in percent.
    pub usage: Option<u8>,
    /// The agent's current mode, when it advertises modes.
    pub mode: Option<String>,
    pub link: Link,
    /// Why the chat's history can't be saved now; `None` while it is saved.
    pub unsaved: Option<Unsaved>,
    pub turn: Turn,
    pub items: Vec<Item>,
    pub permission: Option<Permission>,
    pub install: Install,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AgentKind {
    ClaudeCode,
    Codex,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Agent {
    pub kind: AgentKind,
    pub name: String,
}

impl Agent {
    pub(crate) fn claude_code() -> Self {
        Self {
            kind: AgentKind::ClaudeCode,
            name: "Claude Code".into(),
        }
    }

    pub(crate) fn codex() -> Self {
        Self {
            kind: AgentKind::Codex,
            name: "Codex".into(),
        }
    }

    /// The daemon's harness identity, for the agent's own mark.
    pub(crate) fn harness(&self) -> Option<&'static str> {
        match self.kind {
            AgentKind::ClaudeCode => Some("claude"),
            AgentKind::Codex => Some("codex"),
            AgentKind::Other => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Machine {
    pub name: String,
    pub local: bool,
}

impl Machine {
    pub(crate) fn this_mac() -> Self {
        Self {
            name: "This Mac".into(),
            local: true,
        }
    }
}

/// Why a chat's history can't be saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Unsaved {
    pub reason: SavingReason,
    /// The chat's folder on its machine, when the app may know it.
    pub folder: Option<String>,
}

/// The link to the machine the chat runs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Link {
    Live,
    /// The machine is connected, and the chat's own state is on its way
    /// (a first subscribe, or a resubscribe after a reconnect). What shows
    /// may be out of date, so a permission's answers stay hidden.
    Opening,
    /// The link to the machine is being opened: nothing can be sent yet,
    /// and nothing typed is lost (the composer keeps it).
    Connecting,
    /// The machine refused this chat: the transcript is what was last known,
    /// and the chat takes no messages or answers here.
    Gone(Gone),
    /// Reconnecting: the transcript is last known and nothing can be sent.
    Away {
        attempt: u32,
        next_in: Duration,
    },
}

/// Why the machine refused a chat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Gone {
    /// The machine has no such chat (it was closed there).
    UnknownChat,
    /// The machine follows too many chats for this window already.
    TooMany,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Turn {
    Idle,
    Running,
    /// The daemon restarted mid-turn; the notice ended it (#895 decision 9).
    Interrupted,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Item {
    User {
        text: String,
        images: Vec<ImageRef>,
    },
    Assistant {
        markdown: String,
        streaming: bool,
    },
    /// Finished tool calls folded into one "N steps" row.
    Steps {
        steps: Vec<Step>,
    },
    /// Tool calls shown one per row: the live one, or an edit with its diff.
    Tools {
        steps: Vec<Step>,
    },
    Notice(Notice),
}

/// A picture sent with a message: its name, and its file once the store has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImageRef {
    pub name: String,
    pub path: Option<std::path::PathBuf>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ToolKind {
    Read,
    Edit,
    Execute,
    Search,
    Fetch,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StepStatus {
    Running,
    Done,
    Failed,
    Stopped,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Step {
    pub kind: ToolKind,
    /// What was done, as a verb: "Run", "Edit", "Search".
    pub verb: String,
    /// What it was done to, in monospace: a command, a path, a query.
    pub subject: String,
    /// The right-hand figure: "12 of 20 runs", "3 matches".
    pub detail: Option<String>,
    pub status: StepStatus,
    pub diff: Option<Diff>,
}

/// An edit's unified diff, as lines the daemon already worked out.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Diff {
    pub lines: Vec<DiffLine>,
    pub open: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DiffLine {
    Hunk(String),
    Context(u32, String),
    Added(u32, String),
    Removed(u32, String),
}

impl Diff {
    /// Lines added and removed, for the collapsed row.
    pub(crate) fn counts(&self) -> (usize, usize) {
        self.lines
            .iter()
            .fold((0, 0), |(add, del), line| match line {
                DiffLine::Added(..) => (add + 1, del),
                DiffLine::Removed(..) => (add, del + 1),
                _ => (add, del),
            })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Notice {
    DaemonRestarted,
    Resumed,
    Text(String),
}

impl Notice {
    pub(crate) fn text(&self) -> &str {
        match self {
            Self::DaemonRestarted => "Daemon restarted · the turn was interrupted",
            Self::Resumed => "Chat resumed",
            Self::Text(text) => text,
        }
    }
}

/// A request, named so that no other is taken for it. Every chat numbers its
/// own from 1, and a pane can go from one chat to another.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Asked {
    pub chat: String,
    pub number: u64,
}

/// A permission the agent waits on. Only the inline card answers it
/// (#895 decision 1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Permission {
    /// Which request this is: two that read alike are still two.
    pub key: Asked,
    /// "Claude Code wants to run a command".
    pub title: String,
    /// The command or path, verbatim.
    pub body: String,
    /// A dimmed line under the body: where it runs.
    pub context: Option<String>,
    /// The lasting answer in the agent's own words ("Yes, and don't ask again
    /// for npm commands"), when it offers one.
    pub always: Option<String>,
    /// The agent's other options, for More.
    pub more: Vec<PermissionOption>,
    /// "waiting · 2 min".
    pub waiting: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PermissionOption {
    pub id: String,
    pub label: String,
    /// It allows for good, which the menu says after the label.
    pub lasting: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Answer {
    Allow,
    AllowAlways,
    Deny,
    Option(String),
}

/// Whether the chat's adapter was found on its machine (#895 decision 10).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Install {
    Found,
    Missing(Missing),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Missing {
    /// Each agent the machine was checked for, and what was found.
    pub agents: Vec<(Agent, Presence)>,
    /// The command that lists the agents on that machine.
    pub command: String,
}

/// One agent's line in the not-installed list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Presence {
    Found,
    /// Not found, with where it was looked for.
    NotFound(String),
}

impl ViewModel {
    /// The chat's label: the agent's title, else the first message, else
    /// "New chat" (#895 decision 11). The agent shows in the mark, not here.
    pub(crate) fn title(&self) -> String {
        if let Some(title) = self.title.as_deref().map(str::trim)
            && !title.is_empty()
        {
            return one_line(title, TITLE_MAX);
        }
        self.items
            .iter()
            .find_map(|item| match item {
                Item::User { text, .. } if !text.trim().is_empty() => {
                    Some(one_line(text.trim(), TITLE_MAX))
                }
                _ => None,
            })
            .unwrap_or_else(|| UNTITLED.into())
    }

    /// Whether the machine chip shows: a remote chat, or more than one
    /// machine connected (#895 decision 4).
    pub(crate) fn shows_machine(&self) -> bool {
        !self.machine.local || self.machines_connected > 1
    }

    /// What the chat is doing, in a word or two, for a header beside the
    /// title. `None` when it waits for nothing.
    pub(crate) fn state_label(&self) -> Option<&'static str> {
        if matches!(self.install, Install::Missing(_)) {
            return Some("Not installed");
        }
        if self.permission.is_some() {
            return Some("Needs input");
        }
        match self.turn {
            Turn::Running => Some("Working"),
            Turn::Interrupted => Some("Interrupted"),
            Turn::Idle => None,
        }
    }

    pub(crate) fn away(&self) -> bool {
        matches!(self.link, Link::Away { .. })
    }

    /// What the line about an unsaved history says after its first words:
    /// why, and what the person can do. While the machine is away its last
    /// word on this may be old, so there is no line.
    pub(crate) fn unsaved_reason(&self) -> Option<String> {
        let unsaved = self.unsaved.as_ref().filter(|_| !self.away())?;
        let on = match self.machine.local {
            true => String::new(),
            false => format!(" on {}", self.machine.name),
        };
        Some(match unsaved.reason {
            SavingReason::DiskFull => {
                format!("The disk{on} is full. Free some space and saving continues by itself.")
            }
            SavingReason::NotAllowed => {
                format!("tmux-ide isn't allowed to write to its folder{on}.")
            }
            SavingReason::FolderGone => {
                format!("Its folder{on} is gone and can't be made again.")
            }
            SavingReason::Other => format!("tmux-ide can't write to its folder{on}."),
        })
    }

    /// The folder to name after that, when naming it helps.
    pub(crate) fn unsaved_folder(&self) -> Option<&str> {
        let unsaved = self.unsaved.as_ref()?;
        match unsaved.reason {
            SavingReason::DiskFull => None,
            _ => unsaved.folder.as_deref(),
        }
    }

    /// Whether a message or a Stop can go out now: the link is up. While
    /// it connects, is away, or the chat was refused, nothing is sent.
    pub(crate) fn can_send(&self) -> bool {
        matches!(self.link, Link::Live | Link::Opening)
    }

    /// Why the permission card shows no answers, when the link is the
    /// reason (away has its own line, with the machine's name).
    pub(crate) fn answers_held(&self) -> Option<&'static str> {
        match self.link {
            Link::Opening => Some("Checking this request is still waiting…"),
            Link::Connecting => Some("Connecting… you can answer once it's connected."),
            Link::Gone(_) => Some("This request can no longer be answered here."),
            Link::Live | Link::Away { .. } => None,
        }
    }

    /// Whether the permission card shows its answers: only while the chat
    /// is live. While the machine is away it shows the last known request
    /// with none (#895 decision 8), and likewise while the chat's state is
    /// still on its way after a reconnect: the request may be answered.
    pub(crate) fn answers_shown(&self) -> bool {
        self.permission.is_some() && self.link == Link::Live
    }

    /// The composer's placeholder.
    pub(crate) fn placeholder(&self) -> String {
        if self.away() {
            return format!(
                "{} is away. You can send again when it's back.",
                self.machine.name
            );
        }
        match self.link {
            Link::Connecting => {
                return format!(
                    "Connecting to {}… You can send once it's connected.",
                    self.machine.name
                );
            }
            Link::Gone(Gone::UnknownChat) => {
                return format!("This chat is no longer on {}.", self.machine.name);
            }
            Link::Gone(Gone::TooMany) => {
                return "Too many chats are open on this machine to follow this one.".into();
            }
            Link::Live | Link::Opening | Link::Away { .. } => {}
        }
        if self.permission.is_some() {
            return format!("Send a message to deny and redirect {}", self.agent.name);
        }
        format!("Message {}", self.agent.name)
    }

    /// The line beside the attach button.
    /// While a permission waits the turn is paused on the user: the line
    /// says what a send does once there is a draft (#895 decision 1).
    pub(crate) fn hint(&self, draft_empty: bool) -> String {
        if self.answers_shown() {
            return match draft_empty {
                true => PASTE_HINT.into(),
                false => format!(
                    "Sending denies the request and redirects {}",
                    self.agent.name
                ),
            };
        }
        if !self.can_send() && !self.away() {
            return "Nothing is sent until the chat is connected".into();
        }
        match (self.away(), self.turn) {
            (true, _) | (false, Turn::Idle) => PASTE_HINT.into(),
            (false, Turn::Running) => "Type to steer this turn".into(),
            (false, Turn::Interrupted) => "Resume, or send a message to carry on".into(),
        }
    }

    /// The composer's main button for a draft that is empty or not
    /// (#895 decisions 7 and 9).
    pub(crate) fn primary(&self, draft_empty: bool) -> Primary {
        if !self.can_send() {
            return Primary::Send { ready: false };
        }
        // A waiting permission pauses the turn: there is nothing to stop,
        // and a draft denies and redirects (#895 decision 1).
        if self.answers_shown() {
            return Primary::Send {
                ready: !draft_empty,
            };
        }
        match (self.turn, draft_empty) {
            (Turn::Running, true) => Primary::Stop,
            (Turn::Interrupted, true) => Primary::Resume,
            (_, empty) => Primary::Send { ready: !empty },
        }
    }

    /// What sending a draft does now. `None` when nothing can be sent.
    pub(crate) fn send_kind(&self, draft_empty: bool) -> Option<SendKind> {
        if !self.can_send() || draft_empty {
            return None;
        }
        Some(if self.permission.is_some() {
            SendKind::DenyAndRedirect
        } else {
            match self.turn {
                Turn::Running => SendKind::Steer,
                Turn::Interrupted => SendKind::Resume,
                Turn::Idle => SendKind::Prompt,
            }
        })
    }
}

/// The composer's main button.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Primary {
    /// `ready` is false while the draft is empty or the machine is away.
    Send {
        ready: bool,
    },
    Stop,
    Resume,
}

/// What a sent message does to the chat.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SendKind {
    Prompt,
    /// Cancels the running turn, then sends (#895 decision 7).
    Steer,
    /// Resumes a chat the daemon restart interrupted (#895 decision 9).
    Resume,
    /// Denies the waiting permission and redirects the agent (#895 decision 1).
    DenyAndRedirect,
}

/// Whether a pane this wide folds the meta row into the compact menu.
pub(crate) fn compact(width: Pixels) -> bool {
    f32::from(width) < COMPACT_BELOW
}

/// Whether a pane this wide keeps only the icon on the composer's buttons.
pub(crate) fn narrow(width: Pixels) -> bool {
    f32::from(width) < NARROW_BELOW
}

/// "3 steps · read 2 files, searched once".
pub(crate) fn fold_summary(steps: &[Step]) -> String {
    let count = |kind| steps.iter().filter(|s| s.kind == kind).count();
    let mut parts = Vec::new();
    let reads = count(ToolKind::Read);
    if reads > 0 {
        parts.push(format!("read {}", plural(reads, "file", "files")));
    }
    let edits = count(ToolKind::Edit);
    if edits > 0 {
        parts.push(format!("edited {}", plural(edits, "file", "files")));
    }
    let searches = count(ToolKind::Search);
    if searches > 0 {
        parts.push(format!("searched {}", times(searches)));
    }
    let runs = count(ToolKind::Execute);
    if runs > 0 {
        parts.push(format!("ran {}", plural(runs, "command", "commands")));
    }
    let head = plural(steps.len(), "step", "steps");
    match parts.is_empty() {
        true => head,
        false => format!("{head} · {}", parts.join(", ")),
    }
}

/// Whether any folded step failed: the fold flags it.
pub(crate) fn fold_failed(steps: &[Step]) -> bool {
    steps.iter().any(|s| s.status == StepStatus::Failed)
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

fn times(n: usize) -> String {
    match n {
        1 => "once".into(),
        2 => "twice".into(),
        n => format!("{n} times"),
    }
}

/// `text` on one line, cut to `max` characters with an ellipsis.
fn one_line(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", line[..at].trim_end()),
        None => line,
    }
}
