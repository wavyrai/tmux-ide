//! `<theme>+chat` (#895, #925): a chat on pane-b beside the terminal, with a
//! short transcript, from a lane that holds a fixed store. `+rest` selects
//! the terminal, so the chat shows on a resting card. Dev-only, behind the
//! `visual-capture` feature.
use super::conn::{Hub, Lane, Spawn, Store};
use crate::tmux_snapshot::{SnapshotView, browser};
use gpui::App;
use herdr_client::{
    tmux_daemon::{
        CatalogSource, ChatCommand, ChatHarness, ChatId, ChatItem, ChatLink, ChatStatus,
        CommandReply, LaneState, RequestId, SendError,
    },
    tmux_topology::ChatBadge,
};
use std::rc::Rc;

const CHAT: &str = "chat_capture0001";

fn chat_id() -> Option<ChatId> {
    ChatId::try_from(CHAT.to_owned()).ok()
}

/// The machine the chat runs on: this Mac, or with `+remote` one with a long
/// name. Its lane is the fixed one, so nothing is opened there.
pub(in crate::tmux_snapshot) fn place(view: &mut SnapshotView, extras: &[&str]) {
    const REMOTE: &str = "build-server-amsterdam-03.example";
    view.chat.test_source = if extras.contains(&"remote") {
        view.browser_state.remote_copy.machine = REMOTE.into();
        CatalogSource::saved(REMOTE, None).ok()
    } else {
        Some(CatalogSource::Local(
            "/nonexistent/capture/daemon.json".into(),
        ))
    };
}

/// pane-b is the chat; `focused` selects it, otherwise pane-a.
pub(in crate::tmux_snapshot) fn with_chat(
    mut state: browser::State,
    focused: bool,
    scene: Scene,
) -> browser::State {
    if let Some(chat_id) = chat_id() {
        state.chat_panes.insert(
            "pane-b".into(),
            ChatBadge {
                chat_id,
                harness: ChatHarness::ClaudeCode,
            },
        );
    }
    // The daemon lists a chat as an agent, so the sidebar shows its title.
    let (status, waits) = match scene {
        Scene::Streaming => ("WORKING", false),
        Scene::Permission => ("BLOCKED", true),
        Scene::Interrupted | Scene::Idle => ("IDLE", false),
    };
    state.workspace_agents = serde_json::from_value(serde_json::json!({
        "sessionId": state.selected_session, "revision": 1, "phase": "live",
        "rows": [{"key": "chat", "sessionId": state.selected_session, "paneId": "pane-b",
            "name": "Reconnect flake", "sessionLabel": "tmux-ide",
            "harness": "claude-code", "status": status, "attention": waits,
            "available": true, "chat": {"statusText": null}}],
        "observedSessions": 1, "totalSessions": 1, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null}))
    .ok();
    state.selected_pane = Some(if focused { "pane-b" } else { "pane-a" }.into());
    state
}

/// What the captured chat is doing (#929).
#[derive(Clone, Copy)]
pub(in crate::tmux_snapshot) enum Scene {
    /// An answer streams in.
    Streaming,
    /// A permission waits.
    Permission,
    /// The daemon restarted mid-turn: Resume.
    Interrupted,
    /// The turn is done (#925's captures).
    Idle,
}

/// `+streaming`, `+permission` or `+interrupted`; otherwise idle.
pub(in crate::tmux_snapshot) fn scene(extras: &[&str]) -> Scene {
    if extras.contains(&"streaming") {
        Scene::Streaming
    } else if extras.contains(&"permission") {
        Scene::Permission
    } else if extras.contains(&"interrupted") {
        Scene::Interrupted
    } else {
        Scene::Idle
    }
}

/// `+w<N>`: a window N px wide.
pub(in crate::tmux_snapshot) fn window_width(extras: &[&str]) -> Option<f32> {
    extras
        .iter()
        .find_map(|extra| extra.strip_prefix('w')?.parse::<f32>().ok())
        .filter(|width| (300. ..=4000.).contains(width))
}

/// Every window's lane is the fixed one.
pub(in crate::tmux_snapshot) fn install(scene: Scene, cx: &mut App) {
    let spawn: Spawn = Rc::new(move |_, _| Some(Box::new(Fixed::new(scene)) as Box<dyn Lane>));
    cx.default_global::<Hub>().spawn = Some(spawn);
}

struct Fixed {
    items: Vec<ChatItem>,
    status: Option<ChatStatus>,
}

impl Fixed {
    fn new(scene: Scene) -> Self {
        let item = |value: serde_json::Value| serde_json::from_value::<ChatItem>(value).ok();
        let mut items = vec![
            item(
                serde_json::json!({"id": "i1", "revision": 1, "seq": 1, "turn": 1,
                "type": "user", "text": "Why does the reconnect test flake?",
                "clientMsgId": null, "by": "lane:capture"}),
            ),
            item(
                serde_json::json!({"id": "i2", "revision": 1, "seq": 2, "turn": 1,
                "type": "tool", "toolCallId": "c1", "kind": "read",
                "title": "Read src/reconnect.rs", "status": "completed",
                "input": {}, "output": "", "diff": []}),
            ),
            item(
                serde_json::json!({"id": "i3", "revision": 1, "seq": 3, "turn": 1,
                "type": "agent_text",
                "text": "The test waits a fixed **200 ms** for the lane to come back. Under load the backoff's first retry takes 2 s, so the wait should follow the lane's state instead."}),
            ),
        ];
        let phase = match scene {
            Scene::Streaming => "running",
            Scene::Permission => "waiting",
            Scene::Interrupted => "stopped",
            Scene::Idle => "idle",
        };
        match scene {
            Scene::Permission => items.push(item(serde_json::json!({"id": "i4",
                "revision": 1, "seq": 4, "turn": 1, "type": "permission", "key": "p1",
                "toolCallId": null, "title": "Run cargo test -p herdr-client chat_lane",
                "detail": "cargo test -p herdr-client chat_lane -- --test-threads 1",
                "options": [
                    {"optionId": "yes", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "always", "name": "Yes, and don't ask again for cargo test commands", "kind": "allow_always"},
                    {"optionId": "no", "name": "Reject", "kind": "reject_once"}],
                "state": {"status": "pending"}}))),
            Scene::Interrupted => items.push(item(serde_json::json!({"id": "i4",
                "revision": 1, "seq": 4, "turn": 1, "type": "notice",
                "text": "Daemon restarted: the turn was interrupted"}))),
            Scene::Streaming | Scene::Idle => {}
        }
        let status = serde_json::from_value(serde_json::json!({"phase": phase,
            "harness": "claude-code", "title": {"text": "Reconnect flake", "source": "agent"},
            "login": {"kind": "subscription", "plan": "max", "label": "Claude Max subscription"},
            "lastStopReason": null, "mode": null, "usage": {"used": 42000, "size": 200000}}))
        .ok();
        Self {
            items: items.into_iter().flatten().collect(),
            status,
        }
    }
}

impl Lane for Fixed {
    fn follow(&self, _: ChatId) {}
    fn unfollow(&self, _: &ChatId) {}
    fn send(&self, _: &ChatId, _: ChatCommand) -> Result<RequestId, SendError> {
        Err(SendError::NotLive)
    }
    fn read(&self, _: &ChatId, read: &mut dyn FnMut(Store<'_>)) {
        read(Store {
            items: &self.items,
            status: self.status.as_ref(),
            link: ChatLink::Live,
            saving: None,
            omitted: 0,
            version: 1,
        });
    }
    fn state(&self) -> LaneState {
        LaneState::Live
    }
    fn take_replies(&self) -> Vec<CommandReply> {
        Vec::new()
    }
}
