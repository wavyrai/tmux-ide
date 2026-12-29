//! One chat as the app holds it: the items in order, the status, and the
//! `seq` of the last event applied. The lane fills it from a snapshot or a
//! catch-up, then from live events; the view reads it.
//!
//! The daemon never sends a gap: a viewer that falls behind is closed and
//! resubscribes. So an event this store cannot apply in order means the store
//! and the daemon disagree, and the only safe repair is a new snapshot.
use super::chat_wire::{
    ChatId, ChatItem, ChatSnapshot, ChatStatus, ItemId, LiveEvent, LoggedEvent, PermissionItem,
    PermissionState, SavingProblem,
};

/// The most text one chat keeps in the app. Past it the oldest items are
/// dropped and counted, as the daemon does for its 4 MiB snapshot.
pub const MAX_STORE_BYTES: usize = 32 << 20;

/// Where a chat's subscription stands on the current lane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatLink {
    /// Asked for; the snapshot or catch-up has not arrived yet. The store
    /// still shows what it had.
    Opening,
    /// Up to date with the daemon, and following live events.
    Live,
    /// The lane is down. The store keeps what it had; a permission's answers
    /// stay hidden until the link is back (#895 decision 8).
    Away,
    /// The daemon has no such chat.
    UnknownChat,
    /// The lane follows too many chats already.
    TooMany,
    /// The daemon refused it for a reason this app does not know.
    Refused,
}

/// The store and the daemon disagree. The lane resubscribes from
/// [`ChatStore::resume_from`], which is then `None`: a snapshot.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Lost;

#[derive(Debug)]
pub struct ChatStore {
    chat_id: ChatId,
    /// The seq of the last event applied; `None` before the first snapshot.
    seq: Option<u64>,
    status: Option<ChatStatus>,
    /// In item id order, which is the order the daemon made them.
    items: Vec<ChatItem>,
    omitted: u64,
    bytes: usize,
    viewers: Option<u64>,
    saving: Option<SavingProblem>,
    link: ChatLink,
    /// Bumped on every change the view can see.
    version: u64,
}

impl ChatStore {
    pub(super) fn new(chat_id: ChatId) -> Self {
        Self {
            chat_id,
            seq: None,
            status: None,
            items: Vec::new(),
            omitted: 0,
            bytes: 0,
            viewers: None,
            saving: None,
            link: ChatLink::Opening,
            version: 0,
        }
    }
    pub fn chat_id(&self) -> &ChatId {
        &self.chat_id
    }
    /// The seq of the last event applied; a resubscribe asks for what follows.
    pub fn seq(&self) -> Option<u64> {
        self.seq
    }
    pub fn status(&self) -> Option<&ChatStatus> {
        self.status.as_ref()
    }
    pub fn items(&self) -> &[ChatItem] {
        &self.items
    }
    pub fn item(&self, id: ItemId) -> Option<&ChatItem> {
        self.position(id).ok().map(|at| &self.items[at])
    }
    /// Older items left out, by the daemon's snapshot or this store's bound.
    pub fn omitted_items(&self) -> u64 {
        self.omitted
    }
    /// How many viewers the chat has, this one included, once the daemon said.
    pub fn viewers(&self) -> Option<u64> {
        self.viewers
    }
    /// Why the chat's history can't be saved now; `None` while it is saved.
    pub fn saving_problem(&self) -> Option<SavingProblem> {
        self.saving
    }
    pub fn link(&self) -> ChatLink {
        self.link
    }
    /// Changes whenever anything the view shows changes.
    pub fn version(&self) -> u64 {
        self.version
    }
    /// The permissions still waiting for an answer, oldest first.
    pub fn pending_permissions(&self) -> impl Iterator<Item = &PermissionItem> {
        self.items.iter().filter_map(|item| match item {
            ChatItem::Permission(p) if p.state == PermissionState::Pending => Some(p),
            _ => None,
        })
    }

    /// True when that changed. One that comes before the snapshot or catch-up
    /// is an earlier subscription's, and may be old.
    pub(super) fn set_saving(&mut self, problem: Option<SavingProblem>) -> bool {
        let changed = self.link == ChatLink::Live && self.saving != problem;
        if changed {
            self.saving = problem;
            self.version += 1;
        }
        changed
    }

    pub(super) fn set_link(&mut self, link: ChatLink) {
        // The daemon says it again after a subscribe while it is still so.
        if link != ChatLink::Live {
            self.saving = None;
        }
        if self.link != link {
            self.link = link;
            self.version += 1;
        }
    }

    /// The whole chat: replaces everything this store held.
    pub(super) fn apply_snapshot(&mut self, snapshot: ChatSnapshot) {
        let mut items = snapshot.items;
        items.sort_by_key(ChatItem::id);
        items.dedup_by_key(|item| item.id());
        self.items = items;
        self.bytes = self.items.iter().map(ChatItem::weight).sum();
        self.omitted = snapshot.omitted_items;
        self.seq = Some(snapshot.seq);
        self.status = Some(snapshot.status);
        self.link = ChatLink::Live;
        self.version += 1;
        self.bound();
    }

    /// The events after `after_seq`, which must be this store's own seq.
    pub(super) fn apply_catchup(
        &mut self,
        after_seq: u64,
        events: Vec<LoggedEvent>,
    ) -> Result<(), Lost> {
        if self.seq != Some(after_seq) {
            return Err(self.lost());
        }
        for event in events {
            self.apply_logged(event)?;
        }
        self.link = ChatLink::Live;
        self.version += 1;
        Ok(())
    }

    pub(super) fn apply_live(&mut self, event: LiveEvent) -> Result<(), Lost> {
        match event {
            LiveEvent::ViewerCount(count) => {
                self.viewers = Some(count.count);
                self.version += 1;
                Ok(())
            }
            LiveEvent::Later { .. } => Ok(()),
            // Sent by an earlier subscription, before the daemon took this
            // one: the snapshot or catch-up it is waiting for holds it.
            LiveEvent::Logged(_) if self.link == ChatLink::Opening => Ok(()),
            LiveEvent::Logged(event) => self.apply_logged(*event),
        }
    }

    fn apply_logged(&mut self, event: LoggedEvent) -> Result<(), Lost> {
        let Some(seq) = self.seq else {
            return Err(self.lost());
        };
        // Already applied.
        if event.seq() <= seq {
            return Ok(());
        }
        if event.seq() != seq + 1 {
            return Err(self.lost());
        }
        match event {
            LoggedEvent::Upsert { item, .. } => self.upsert(item),
            LoggedEvent::Append {
                id, revision, text, ..
            } => {
                let Ok(at) = self.position(id) else {
                    return Err(self.lost());
                };
                let Some((head, body)) = self.items[at].streamed_text() else {
                    return Err(self.lost());
                };
                if head.revision + 1 != revision {
                    return Err(self.lost());
                }
                head.revision = revision;
                head.seq = seq + 1;
                if let Some(body) = body {
                    body.push_str(&text);
                    self.bytes += text.len();
                }
            }
            LoggedEvent::State { status, .. } => self.status = Some(status),
            LoggedEvent::Later { .. } => {}
        }
        self.seq = Some(seq + 1);
        self.version += 1;
        self.bound();
        Ok(())
    }

    fn upsert(&mut self, item: ChatItem) {
        let weight = item.weight();
        match self.position(item.id()) {
            Ok(at) => {
                self.bytes = self.bytes - self.items[at].weight() + weight;
                self.items[at] = item;
            }
            // An item this store dropped for its bound stays dropped.
            Err(0) if self.omitted > 0 && !self.items.is_empty() => {}
            Err(at) => {
                self.bytes += weight;
                self.items.insert(at, item);
            }
        }
    }

    /// Drops the oldest items while the store holds more than its bound,
    /// keeping at least the newest one.
    fn bound(&mut self) {
        let mut drop = 0;
        while self.bytes > MAX_STORE_BYTES && drop + 1 < self.items.len() {
            self.bytes -= self.items[drop].weight();
            drop += 1;
        }
        if drop > 0 {
            self.items.drain(..drop);
            self.omitted += drop as u64;
        }
    }

    fn position(&self, id: ItemId) -> Result<usize, usize> {
        self.items.binary_search_by_key(&id, ChatItem::id)
    }

    /// The store and the daemon disagree: forget the seq so nothing more
    /// applies, and ask for a snapshot. What the store shows stays until it
    /// arrives.
    fn lost(&mut self) -> Lost {
        self.seq = None;
        self.set_link(ChatLink::Opening);
        Lost
    }

    /// Where a new subscription for this chat starts.
    pub(super) fn resume_from(&self) -> Option<u64> {
        self.seq
    }
}

#[cfg(test)]
#[path = "chat_store_tests.rs"]
mod tests;
