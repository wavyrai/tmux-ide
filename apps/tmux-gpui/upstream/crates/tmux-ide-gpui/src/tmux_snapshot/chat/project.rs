//! A chat as the kit draws it: S4's store and lane state, made into the
//! kit's [`ViewModel`]. Pure, so tests build it from recorded items.
use super::diff;
use crate::chat_kit::model::{
    self, Agent, AgentKind, Asked, Gone, Install, Item, Link, Machine, Missing, Notice, Permission,
    PermissionOption as KitOption, Presence, Step, StepStatus, Turn, ViewModel,
};
use crate::chat_kit::permission;
use herdr_client::tmux_daemon::{
    ChatHarness, ChatId, ChatItem, ChatLink, ChatPhase, ChatStatus, LaneState, PermissionItem,
    PermissionOption, PermissionOptionKind, PermissionState, SavingProblem, TitleSource, ToolItem,
    ToolKind, ToolStatus,
};
use std::time::Duration;

/// The daemon's notice when a restart ended a turn (`DAEMON_RESTART_NOTICE`).
const RESTART_NOTICE: &str = "Daemon restarted: the turn was interrupted";
/// What a failed start says when the adapter's command is missing.
const START_FAILED: [&str; 2] = ["The agent could not start:", "Agent start failed:"];
/// The command that lists the agents on a machine (#895 decision 10).
pub(super) const DOCTOR: &str = "tmux-ide doctor --agents";
/// The longest permission detail the card shows.
const DETAIL_MAX: usize = 2_000;

/// What the projection reads.
pub(super) struct Inputs<'a> {
    pub chat: &'a ChatId,
    pub items: &'a [ChatItem],
    pub status: Option<&'a ChatStatus>,
    pub omitted: u64,
    pub link: ChatLink,
    pub saving: Option<SavingProblem>,
    pub lane: LaneState,
    /// The agent the pane's badge names, until the status says.
    pub harness: ChatHarness,
    pub machine: Machine,
}

pub(super) fn view_model(inputs: &Inputs) -> ViewModel {
    let harness = inputs.status.map_or(inputs.harness, |s| s.harness);
    let agent = agent(harness);
    let turn = turn(inputs.status.map(|s| s.phase));
    let (items, permission) = transcript(inputs, &agent, turn);
    ViewModel {
        title: inputs.status.and_then(|s| match s.title.source {
            TitleSource::Agent | TitleSource::FirstMessage | TitleSource::Unknown => {
                Some(s.title.text.clone())
            }
            TitleSource::Default => None,
        }),
        machine: inputs.machine.clone(),
        machines_connected: 1,
        login: inputs
            .status
            .and_then(|s| s.login.as_ref())
            .map(|login| login.label().to_owned()),
        usage: inputs.status.and_then(|s| s.usage).and_then(|usage| {
            (usage.size > 0. && usage.used.is_finite())
                .then(|| (usage.used / usage.size * 100.).clamp(0., 100.).round() as u8)
        }),
        mode: inputs.status.and_then(|s| s.mode.clone()),
        link: link(inputs.lane, inputs.link),
        unsaved: inputs.saving,
        install: install(inputs, &agent),
        agent,
        turn,
        items,
        permission,
    }
}

pub(super) fn agent(harness: ChatHarness) -> Agent {
    match harness {
        ChatHarness::ClaudeCode => Agent::claude_code(),
        ChatHarness::Custom | ChatHarness::Unknown => Agent {
            kind: AgentKind::Other,
            name: "Agent".into(),
        },
    }
}

/// The lane's state and the chat's subscription, as the kit's link. Answers
/// show only while both are live (#895 decision 8; review-886's note N2 on
/// #894: after a reconnect, a permission may already be answered until the
/// chat's catch-up arrives).
pub(super) fn link(lane: LaneState, chat: ChatLink) -> Link {
    match lane {
        LaneState::Down { failures } => Link::Away {
            attempt: failures,
            next_in: retry_after(failures),
        },
        LaneState::Unsupported => Link::Away {
            attempt: 0,
            next_in: Duration::from_secs(600),
        },
        LaneState::Connecting => Link::Connecting,
        LaneState::Live => match chat {
            ChatLink::Live => Link::Live,
            // The daemon refused the subscription; the store keeps what it
            // had, so a permission may show, but nothing can answer it.
            ChatLink::UnknownChat => Link::Gone(Gone::UnknownChat),
            ChatLink::TooMany => Link::Gone(Gone::TooMany),
            ChatLink::Refused => Link::Gone(Gone::Refused),
            ChatLink::Opening => Link::Opening,
            ChatLink::Away => Link::Away {
                attempt: 0,
                next_in: retry_after(1),
            },
        },
    }
}

/// The lane's wait before it opens again: 2 s, doubling to a minute.
fn retry_after(failures: u32) -> Duration {
    let doubled = Duration::from_secs(2).saturating_mul(1 << failures.saturating_sub(1).min(16));
    doubled.min(Duration::from_secs(60))
}

fn turn(phase: Option<ChatPhase>) -> Turn {
    match phase {
        Some(
            ChatPhase::Starting | ChatPhase::Running | ChatPhase::Waiting | ChatPhase::Stopping,
        ) => Turn::Running,
        // A stopped chat has no agent running: the daemon restarted, and the
        // next message or Resume starts it again (#895 decision 9).
        Some(ChatPhase::Stopped) => Turn::Interrupted,
        Some(ChatPhase::Idle | ChatPhase::Failed | ChatPhase::Unknown) | None => Turn::Idle,
    }
}

/// A chat that failed because its adapter's command is missing shows the
/// not-installed state (#895 decision 10). Until S8 detects adapters, the
/// spawn error is how the app knows.
fn install(inputs: &Inputs, agent: &Agent) -> Install {
    let failed = inputs.status.is_some_and(|s| s.phase == ChatPhase::Failed);
    let missing = inputs.items.iter().rev().find_map(|item| match item {
        ChatItem::Error(error) => Some(
            START_FAILED.iter().any(|head| error.text.starts_with(head))
                && error.text.contains("ENOENT"),
        ),
        ChatItem::User(_) | ChatItem::AgentText(_) => Some(false),
        _ => None,
    });
    if !(failed && missing == Some(true)) {
        return Install::Found;
    }
    let command = match agent.kind {
        AgentKind::ClaudeCode => "claude-agent-acp",
        _ => "the agent's adapter",
    };
    Install::Missing(Missing {
        agents: vec![(
            agent.clone(),
            Presence::NotFound(format!(
                "{command} is not on {}'s PATH",
                inputs.machine.name
            )),
        )],
        command: DOCTOR.into(),
    })
}

/// An item of a type only a later daemon knows.
const LATER_ITEM: &str = "This version can't show this item";

/// The rows, and the oldest permission still waiting.
fn transcript(inputs: &Inputs, agent: &Agent, turn: Turn) -> (Vec<Item>, Option<Permission>) {
    let mut out = Vec::new();
    let mut permission = None;
    let mut folded: Vec<Step> = Vec::new();
    let mut live: Vec<Step> = Vec::new();
    if inputs.omitted > 0 {
        out.push(Item::Notice(Notice::Text(format!(
            "{} earlier {} not shown",
            inputs.omitted,
            if inputs.omitted == 1 { "item" } else { "items" }
        ))));
    }
    let last = inputs.items.len().checked_sub(1);
    for (at, item) in inputs.items.iter().enumerate() {
        if let ChatItem::Tool(tool) = item {
            let step = step(tool, turn);
            if step.diff.is_none() && step.status != StepStatus::Running {
                if !live.is_empty() {
                    out.push(Item::Tools {
                        steps: std::mem::take(&mut live),
                    });
                }
                folded.push(step);
            } else {
                if !folded.is_empty() {
                    out.push(Item::Steps {
                        steps: std::mem::take(&mut folded),
                    });
                }
                live.push(step);
            }
            continue;
        }
        if matches!(item, ChatItem::Thought(_) | ChatItem::Plan(_)) {
            continue;
        }
        if !folded.is_empty() {
            out.push(Item::Steps {
                steps: std::mem::take(&mut folded),
            });
        }
        if !live.is_empty() {
            out.push(Item::Tools {
                steps: std::mem::take(&mut live),
            });
        }
        match item {
            ChatItem::User(user) => out.push(Item::User {
                text: user.text.clone(),
                images: Vec::new(),
            }),
            ChatItem::AgentText(text) => out.push(Item::Assistant {
                markdown: text.text.clone(),
                streaming: Some(at) == last && turn == Turn::Running,
            }),
            ChatItem::Notice(notice) if notice.text == RESTART_NOTICE => {
                out.push(Item::Notice(Notice::DaemonRestarted));
            }
            ChatItem::Notice(notice) | ChatItem::Error(notice) => {
                out.push(Item::Notice(Notice::Text(notice.text.clone())));
            }
            ChatItem::Permission(request) => match &request.state {
                PermissionState::Pending => {
                    if permission.is_none() {
                        permission = Some(card(inputs.chat, request, agent));
                    }
                }
                state => out.push(Item::Notice(Notice::Text(settled(request, state)))),
            },
            ChatItem::Later(_) => out.push(Item::Notice(Notice::Text(LATER_ITEM.into()))),
            ChatItem::Tool(_) | ChatItem::Thought(_) | ChatItem::Plan(_) => {}
        }
    }
    if !folded.is_empty() {
        out.push(Item::Steps { steps: folded });
    }
    if !live.is_empty() {
        out.push(Item::Tools { steps: live });
    }
    match inputs.link {
        ChatLink::UnknownChat => out.push(Item::Notice(Notice::Text(format!(
            "This chat is no longer on {}.",
            inputs.machine.name
        )))),
        ChatLink::TooMany => out.push(Item::Notice(Notice::Text(
            "Too many chats are open on this machine to follow this one.".into(),
        ))),
        ChatLink::Refused => out.push(Item::Notice(Notice::Text(format!(
            "{} doesn't let this app follow this chat. Updating Tmux IDE may help.",
            inputs.machine.name
        )))),
        _ => {}
    }
    (out, permission)
}

fn step(tool: &ToolItem, turn: Turn) -> Step {
    let (kind, verb) = match tool.kind {
        ToolKind::Read => (model::ToolKind::Read, "Read"),
        ToolKind::Edit => (model::ToolKind::Edit, "Edit"),
        ToolKind::Delete => (model::ToolKind::Edit, "Delete"),
        ToolKind::Move => (model::ToolKind::Edit, "Move"),
        ToolKind::Execute => (model::ToolKind::Execute, "Run"),
        ToolKind::Search => (model::ToolKind::Search, "Search"),
        ToolKind::Fetch => (model::ToolKind::Fetch, "Fetch"),
        ToolKind::Think => (model::ToolKind::Other, "Think"),
        ToolKind::SwitchMode => (model::ToolKind::Other, "Switch mode"),
        ToolKind::Other => (model::ToolKind::Other, "Use"),
    };
    let status = match (tool.status, turn) {
        (ToolStatus::Completed, _) => StepStatus::Done,
        (ToolStatus::Failed, _) => StepStatus::Failed,
        (ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::Unknown, Turn::Running) => {
            StepStatus::Running
        }
        (ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::Unknown, _) => {
            StepStatus::Stopped
        }
    };
    // A title often starts with its own verb ("Read src/a.rs").
    let title = tool.title.trim();
    let subject = title
        .get(..verb.len())
        .filter(|head| head.eq_ignore_ascii_case(verb))
        .and_then(|_| title[verb.len()..].strip_prefix(' '))
        .unwrap_or(title)
        .trim()
        .to_owned();
    Step {
        kind,
        verb: verb.into(),
        subject,
        detail: None,
        status,
        diff: diff::diff(&tool.diff),
    }
}

/// What More calls an answer: the agent's name for it, or ours when there is
/// nothing in it to read.
fn option_words(option: &PermissionOption) -> String {
    permission::readable(&option.name).unwrap_or_else(|| {
        match option.kind {
            PermissionOptionKind::AllowOnce | PermissionOptionKind::AllowAlways => "Allow",
            PermissionOptionKind::RejectOnce => "Deny",
            PermissionOptionKind::RejectAlways => "Deny, and remember it",
            PermissionOptionKind::Unknown => "Other",
        }
        .to_owned()
    })
}

fn card(chat: &ChatId, request: &PermissionItem, agent: &Agent) -> Permission {
    let first = |kind| request.options.iter().find(|o| o.kind == kind);
    let main = [
        first(PermissionOptionKind::AllowOnce),
        first(PermissionOptionKind::AllowAlways),
        first(PermissionOptionKind::RejectOnce),
    ];
    let detail: String = request.detail.chars().take(DETAIL_MAX).collect();
    Permission {
        key: Asked {
            chat: chat.as_str().to_owned(),
            number: request.key.0,
        },
        title: format!("{} asks: {}", agent.name, request.title.trim()),
        body: detail,
        context: None,
        always: first(PermissionOptionKind::AllowAlways).map(|o| o.name.clone()),
        more: request
            .options
            .iter()
            // Which way an unknown answer goes can't be told: it is left out.
            .filter(|o| o.kind != PermissionOptionKind::Unknown)
            .filter(|o| !main.iter().flatten().any(|m| m.option_id == o.option_id))
            .map(|o| KitOption {
                id: o.option_id.clone(),
                label: option_words(o),
                lasting: o.kind == PermissionOptionKind::AllowAlways,
            })
            .collect(),
        waiting: None,
    }
}

/// A permission that is no longer waiting, as one line.
fn settled(request: &PermissionItem, state: &PermissionState) -> String {
    let title = request.title.trim();
    match state {
        PermissionState::Answered { option_id, .. } => {
            let answer = request
                .options
                .iter()
                .find(|o| &o.option_id == option_id)
                .map_or(option_id.as_str(), |o| o.name.as_str());
            format!("{title} · {answer}")
        }
        PermissionState::Cancelled => format!("{title} · canceled"),
        PermissionState::AgentGone => format!("{title} · the agent exited"),
        PermissionState::Pending | PermissionState::Unknown => title.to_owned(),
    }
}

/// The option id an answer from the card picks, for the request `key`
/// names. `None` when the agent offers no such option.
pub(super) fn option_for(request: &PermissionItem, answer: &model::Answer) -> Option<String> {
    let first = |kinds: &[PermissionOptionKind]| {
        kinds.iter().find_map(|kind| {
            request
                .options
                .iter()
                .find(|o| o.kind == *kind)
                .map(|o| o.option_id.clone())
        })
    };
    match answer {
        model::Answer::Allow => first(&[PermissionOptionKind::AllowOnce]),
        model::Answer::AllowAlways => first(&[PermissionOptionKind::AllowAlways]),
        model::Answer::Deny => first(&[
            PermissionOptionKind::RejectOnce,
            PermissionOptionKind::RejectAlways,
        ]),
        model::Answer::Option(id) => request
            .options
            .iter()
            .any(|o| &o.option_id == id && o.kind != PermissionOptionKind::Unknown)
            .then(|| id.clone()),
    }
}

#[cfg(test)]
#[path = "project_tests.rs"]
mod tests;
