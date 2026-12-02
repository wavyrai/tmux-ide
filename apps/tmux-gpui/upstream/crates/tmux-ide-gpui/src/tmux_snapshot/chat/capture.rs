//! `<theme>+chat` (#895, #925): a chat on pane-b beside the terminal, with a
//! short transcript, from a lane that holds a fixed store. `+rest` selects
//! the terminal, so the chat shows on a resting card. Dev-only, behind the
//! `visual-capture` feature.
use super::conn::{Hub, Lane, Spawn, Store};
use crate::tmux_snapshot::browser;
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

/// The machine the capture window shows: nothing is opened there.
pub(in crate::tmux_snapshot) fn source() -> CatalogSource {
    CatalogSource::Local("/nonexistent/capture/daemon.json".into())
}

/// pane-b is the chat; `focused` selects it, otherwise pane-a.
pub(in crate::tmux_snapshot) fn with_chat(
    mut state: browser::State,
    focused: bool,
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
    state.selected_pane = Some(if focused { "pane-b" } else { "pane-a" }.into());
    state
}

/// Every window's lane is the fixed one.
pub(in crate::tmux_snapshot) fn install(cx: &mut App) {
    let spawn: Spawn = Rc::new(|_, _| Some(Box::new(Fixed::new()) as Box<dyn Lane>));
    cx.default_global::<Hub>().spawn = Some(spawn);
}

struct Fixed {
    items: Vec<ChatItem>,
    status: Option<ChatStatus>,
}

impl Fixed {
    fn new() -> Self {
        let item = |value: serde_json::Value| serde_json::from_value::<ChatItem>(value).ok();
        let items = [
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
        let status = serde_json::from_value(serde_json::json!({"phase": "idle",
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
