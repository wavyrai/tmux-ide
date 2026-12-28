//! One window's chats and its lane (S4) to the machine it shows. The window
//! keeps the lane while it shows a chat pane; each chat panel follows its
//! chat on it. Store changes reach the panels' panes outside any render of
//! the window: a streamed token goes to its row alone ([`ChatPane::append_text`]),
//! so the terminal is never drawn for it.
use super::project::{self, Inputs};
use crate::chat_kit::{
    model::{Answer, Asked, Item, Machine},
    pane::{ChatPane, Event},
};
use gpui::{App, Entity, EntityId, Global, WeakEntity};
use herdr_client::tmux_daemon::{
    CatalogSource, ChatCommand, ChatHarness, ChatId, ChatItem, ChatLane, ChatLink, ChatStatus,
    CommandOutcome, CommandReply, ItemId, LaneState, RequestId, SavingProblem, SendError,
};
use std::{cell::RefCell, rc::Rc, sync::Arc};

/// What the window needs of a chat lane. [`ChatLane`] in the app; tests
/// put a fake in its place.
pub(in crate::tmux_snapshot) trait Lane {
    fn follow(&self, chat: ChatId);
    fn unfollow(&self, chat: &ChatId);
    fn send(&self, chat: &ChatId, command: ChatCommand) -> Result<RequestId, SendError>;
    /// Calls `read` with the chat's store, if the chat is followed.
    fn read(&self, chat: &ChatId, read: &mut dyn FnMut(Store<'_>));
    fn state(&self) -> LaneState;
    fn take_replies(&self) -> Vec<CommandReply>;
}

/// A chat's store as the window reads it.
pub(in crate::tmux_snapshot) struct Store<'a> {
    pub items: &'a [ChatItem],
    pub status: Option<&'a ChatStatus>,
    pub link: ChatLink,
    pub saving: Option<&'a SavingProblem>,
    pub omitted: u64,
    /// Changes whenever anything the view shows changes.
    pub version: u64,
}

impl Lane for ChatLane {
    fn follow(&self, chat: ChatId) {
        ChatLane::follow(self, chat);
    }
    fn unfollow(&self, chat: &ChatId) {
        ChatLane::unfollow(self, chat);
    }
    fn send(&self, chat: &ChatId, command: ChatCommand) -> Result<RequestId, SendError> {
        ChatLane::send(self, chat, command)
    }
    fn read(&self, chat: &ChatId, read: &mut dyn FnMut(Store<'_>)) {
        ChatLane::read(self, chat, |store| {
            read(Store {
                items: store.items(),
                status: store.status(),
                link: store.link(),
                saving: store.saving_problem(),
                omitted: store.omitted_items(),
                version: store.version(),
            })
        });
    }
    fn state(&self) -> LaneState {
        ChatLane::state(self)
    }
    fn take_replies(&self) -> Vec<CommandReply> {
        ChatLane::take_replies(self)
    }
}

/// Makes the lane to a machine. The app spawns a [`ChatLane`]; tests hand
/// out fakes.
pub(in crate::tmux_snapshot) type Spawn =
    Rc<dyn Fn(CatalogSource, Arc<dyn Fn() + Send + Sync>) -> Option<Box<dyn Lane>>>;

fn spawn_chat_lane() -> Spawn {
    Rc::new(|source, wake| {
        ChatLane::spawn(source, move || wake())
            .ok()
            .map(|lane| Box::new(lane) as Box<dyn Lane>)
    })
}

/// How many refused or lost commands a window remembers.
const REFUSED_KEPT: usize = 8;

/// What the pane last showed of a store, so a token can go to its row.
#[derive(Default)]
struct Seen {
    version: Option<u64>,
    lane: Option<LaneState>,
    link: Option<ChatLink>,
    status: Option<ChatStatus>,
    saving: Option<SavingProblem>,
    heads: Vec<(ItemId, u64)>,
    machine: Option<Machine>,
}

struct Follow {
    chat: ChatId,
    harness: ChatHarness,
    pane: WeakEntity<ChatPane>,
    seen: Seen,
}

/// One window's chats.
pub(in crate::tmux_snapshot) struct Conn {
    spawn: Spawn,
    lane: Option<(String, Box<dyn Lane>)>,
    follows: Vec<Follow>,
    machine: Machine,
    wake: Arc<dyn Fn() + Send + Sync>,
    /// The last commands the daemon refused or lost, newest last.
    pub refused: Vec<CommandOutcome>,
}

impl Conn {
    pub(in crate::tmux_snapshot) fn new(spawn: Spawn) -> Self {
        Self {
            spawn,
            lane: None,
            follows: Vec::new(),
            machine: Machine::this_mac(),
            wake: Arc::new(|| {}),
            refused: Vec::new(),
        }
    }

    /// A pane shows `chat`: follow it on the lane.
    pub(in crate::tmux_snapshot) fn follow(
        &mut self,
        chat: ChatId,
        harness: ChatHarness,
        pane: &Entity<ChatPane>,
    ) {
        if let Some((_, lane)) = &self.lane {
            lane.follow(chat.clone());
        }
        self.follows.push(Follow {
            chat,
            harness,
            pane: pane.downgrade(),
            seen: Seen::default(),
        });
        (self.wake)();
    }

    /// The pane `pane` is gone, or shows another chat now.
    pub(in crate::tmux_snapshot) fn unfollow(&mut self, pane: EntityId) {
        let Some(at) = self.follows.iter().position(|f| f.pane.entity_id() == pane) else {
            return;
        };
        let gone = self.follows.remove(at);
        if !self.follows.iter().any(|f| f.chat == gone.chat)
            && let Some((_, lane)) = &self.lane
        {
            lane.unfollow(&gone.chat);
        }
    }

    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn follows(&self) -> usize {
        self.follows.len()
    }

    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn lane_state(&self) -> Option<LaneState> {
        self.lane.as_ref().map(|(_, lane)| lane.state())
    }

    /// Keeps one lane to `source`'s machine while a pane follows a chat on
    /// it, and none otherwise. A new machine gets a new lane, and every
    /// chat is followed on it.
    pub(in crate::tmux_snapshot) fn sync(
        &mut self,
        source: Option<CatalogSource>,
        machine: Machine,
        wake: Arc<dyn Fn() + Send + Sync>,
    ) {
        self.wake = wake;
        self.machine = machine;
        let wanted = source.filter(|_| !self.follows.is_empty());
        let key = wanted.as_ref().map(CatalogSource::machine_key);
        if self.lane.as_ref().map(|(k, _)| k) != key.as_ref() {
            self.lane = None;
        }
        let (Some(source), Some(key)) = (wanted, key) else {
            return;
        };
        if self.lane.is_some() {
            return;
        }
        if let Some(lane) = (self.spawn)(source, self.wake.clone()) {
            for follow in &mut self.follows {
                lane.follow(follow.chat.clone());
                follow.seen = Seen::default();
            }
            self.lane = Some((key, lane));
        }
    }

    /// Drops the lane, so the next [`Conn::sync`] opens a new one at once
    /// (Retry now).
    pub(in crate::tmux_snapshot) fn retry_now(&mut self) {
        self.lane = None;
        (self.wake)();
    }

    /// Brings every pane up to date with its store.
    pub(in crate::tmux_snapshot) fn pump(&mut self, cx: &mut App) {
        // A pane that went without its panel's drop reaching here (the
        // panel found the window's chats busy) stops following now.
        let gone: Vec<EntityId> = (self.follows.iter())
            .filter(|f| f.pane.upgrade().is_none())
            .map(|f| f.pane.entity_id())
            .collect();
        for pane in gone {
            self.unfollow(pane);
        }
        let Some((_, lane)) = &self.lane else {
            return;
        };
        let state = lane.state();
        for reply in lane.take_replies() {
            // A refusal changed nothing, and a lost command shows in the
            // chat's items or not at all: the transcript says what happened.
            if !matches!(reply.outcome, CommandOutcome::Done { .. }) {
                if self.refused.len() == REFUSED_KEPT {
                    self.refused.remove(0);
                }
                self.refused.push(reply.outcome);
            }
        }
        for follow in &mut self.follows {
            let Some(pane) = follow.pane.upgrade() else {
                continue;
            };
            let machine = &self.machine;
            let chat = follow.chat.clone();
            lane.read(&chat, &mut |store| {
                update(follow, &pane, store, state, machine, cx);
            });
        }
    }

    /// What the user asked of a chat, sent on the lane. Returns a message
    /// that did not go out (the lane is not live), for the composer to take
    /// back.
    pub(in crate::tmux_snapshot) fn handle(
        &mut self,
        chat: &ChatId,
        event: &Event,
    ) -> Option<String> {
        let command = match event {
            Event::Send { text, .. } => {
                // Pictures go on the lane in a later card; a message of
                // pictures alone has nothing to send yet.
                if text.trim().is_empty() {
                    return None;
                }
                // A prompt during a turn steers it; while a permission waits
                // the daemon denies it first; a stopped chat resumes
                // (#895 decisions 1, 7 and 9).
                ChatCommand::prompt(text.clone())
            }
            Event::Stop => ChatCommand::Cancel,
            Event::Resume | Event::CheckAgain => ChatCommand::Resume,
            Event::Answer(request, answer) => self.answer(chat, request, answer)?,
            Event::RetryNow => {
                self.retry_now();
                return None;
            }
            Event::OpenAgentSetup | Event::OpenSetupGuide | Event::PickImages => return None,
        };
        let sent = match &self.lane {
            Some((_, lane)) => lane.send(chat, command).is_ok(),
            None => false,
        };
        // Not live or not followed: nothing reached the daemon. A message
        // goes back to the composer; a Stop or an answer is shown again by
        // the pane as it was (the card keeps its answers).
        match (sent, event) {
            (false, Event::Send { text, .. }) => Some(text.clone()),
            _ => None,
        }
    }

    /// The answer to the request the card showed, while it still waits: never
    /// to one that came after it.
    fn answer(&self, chat: &ChatId, asked: &Asked, answer: &Answer) -> Option<ChatCommand> {
        // The pane may still show the chat it had before this one.
        if asked.chat != chat.as_str() {
            return None;
        }
        let (_, lane) = self.lane.as_ref()?;
        let mut command = None;
        lane.read(chat, &mut |store| {
            if store.link != ChatLink::Live {
                return;
            }
            let request = store.items.iter().find_map(|item| match item {
                ChatItem::Permission(p)
                    if p.key.0 == asked.number
                        && p.state == herdr_client::tmux_daemon::PermissionState::Pending =>
                {
                    Some(p)
                }
                _ => None,
            });
            command = request.and_then(|request| {
                project::option_for(request, answer).map(|option_id| ChatCommand::Answer {
                    key: request.key,
                    option_id,
                })
            });
        });
        command
    }
}

/// Brings one pane up to date. A store whose only change is more text on
/// its last item, an assistant message, sends that text to its row alone;
/// any other change gives the pane a new view model.
fn update(
    follow: &mut Follow,
    pane: &Entity<ChatPane>,
    store: Store<'_>,
    lane: LaneState,
    machine: &Machine,
    cx: &mut App,
) {
    let seen = &mut follow.seen;
    if seen.version == Some(store.version)
        && seen.lane == Some(lane)
        && seen.machine.as_ref() == Some(machine)
    {
        return;
    }
    let heads: Vec<(ItemId, u64)> = store
        .items
        .iter()
        .map(|item| (item.id(), item.head().revision))
        .collect();
    let same_but_last = seen.heads.len() == heads.len()
        && !heads.is_empty()
        && seen.heads[..heads.len() - 1] == heads[..heads.len() - 1]
        && seen.heads.last().map(|h| h.0) == heads.last().map(|h| h.0);
    let streamed = same_but_last
        && seen.lane == Some(lane)
        && seen.link == Some(store.link)
        && seen.status.as_ref() == store.status
        && seen.saving.as_ref() == store.saving
        && seen.machine.as_ref() == Some(machine);
    let appended = streamed
        && match store.items.last() {
            Some(ChatItem::AgentText(text)) => pane.update(cx, |pane, cx| {
                let at = pane.view_model().items.len().checked_sub(1)?;
                let Some(Item::Assistant { markdown, .. }) = pane.view_model().items.get(at) else {
                    return None;
                };
                let tail = text.text.strip_prefix(markdown.as_str())?.to_owned();
                if !tail.is_empty() {
                    pane.append_text(at, &tail, cx);
                }
                Some(())
            }),
            _ => None,
        }
        .is_some();
    if !appended {
        let vm = project::view_model(&Inputs {
            chat: &follow.chat,
            items: store.items,
            status: store.status,
            omitted: store.omitted,
            link: store.link,
            saving: store.saving,
            lane,
            harness: follow.harness,
            machine: machine.clone(),
        });
        pane.update(cx, |pane, cx| {
            if *pane.view_model() != vm {
                pane.set_view_model(vm, cx);
            }
        });
    }
    *seen = Seen {
        version: Some(store.version),
        lane: Some(lane),
        link: Some(store.link),
        status: store.status.cloned(),
        saving: store.saving.cloned(),
        heads,
        machine: Some(machine.clone()),
    };
}

/// Every window's chats, so a chat panel opened for a window finds them.
#[derive(Default)]
pub(in crate::tmux_snapshot) struct Hub {
    conns: Vec<(WeakEntity<super::super::SnapshotView>, Rc<RefCell<Conn>>)>,
    /// How lanes are made; tests set a fake before any window opens one.
    pub spawn: Option<Spawn>,
}
impl Global for Hub {}

impl Hub {
    /// The window's chats, made on first use.
    pub(in crate::tmux_snapshot) fn conn(
        host: &WeakEntity<super::super::SnapshotView>,
        cx: &mut App,
    ) -> Rc<RefCell<Conn>> {
        let hub = cx.default_global::<Hub>();
        hub.conns.retain(|(view, _)| view.upgrade().is_some());
        if let Some((_, conn)) = hub.conns.iter().find(|(view, _)| view == host) {
            return conn.clone();
        }
        let spawn = hub.spawn.clone().unwrap_or_else(spawn_chat_lane);
        let conn = Rc::new(RefCell::new(Conn::new(spawn)));
        hub.conns.push((host.clone(), conn.clone()));
        // The window's chats, and so its lane, go with the window: a closed
        // window must not keep a socket to the daemon open.
        if let Some(view) = host.upgrade() {
            let gone = host.entity_id();
            cx.observe_release(&view, move |_, cx| {
                if let Some(hub) = cx.try_global::<Hub>()
                    && hub.conns.iter().any(|(view, _)| view.entity_id() == gone)
                {
                    cx.global_mut::<Hub>()
                        .conns
                        .retain(|(view, _)| view.entity_id() != gone);
                }
            })
            .detach();
        }
        conn
    }

    /// How many windows have chats, for the tests.
    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn windows(cx: &App) -> usize {
        cx.try_global::<Hub>().map_or(0, |hub| hub.conns.len())
    }
}
