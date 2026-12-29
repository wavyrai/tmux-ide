//! Our chat contract v1 (`packages/contracts/src/chat.ts`) as the app reads
//! and writes it on the chat lane. The app never speaks ACP: the daemon owns
//! each chat and sends these items and events.
//!
//! Ids, bounds and the fields this app needs are checked as the zod schemas
//! do. What a later daemon adds must not end the lane (#1190): fields this app
//! does not know are ignored, a type or value it does not know reads as
//! `Unknown` or `Later`, and the view leaves it out or says so. None of them
//! ever reads as an allowance.
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};
use std::fmt;

pub(super) const CAPABILITY_PATH: &str = "api/v2/capabilities?chatLane=1";
pub(super) const PATH: &str = "/api/v2/chat";
pub(super) const SUBPROTOCOL: &str = "tmux-ide-chat-v1";
pub(super) const VERSION: u64 = 1;
const FEATURES: [&str; 2] = ["subscribe", "commands"];
/// The daemon closes a viewer whose buffered frames pass 16 MiB
/// (`MAX_BUFFERED_BYTES` in `chat-lane-upgrade.ts`), so no frame it sends is
/// larger. A larger one ends the lane.
pub(super) const MAX_MESSAGE_BYTES: usize = 16 << 20;
/// The daemon closes the lane (1009) on a client frame larger than this.
pub(super) const MAX_CLIENT_FRAME_BYTES: usize = 256 * 1024;
/// The longest prompt, in UTF-16 code units, as zod counts `string.max`.
pub const MAX_PROMPT_UTF16: usize = 100_000;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_VIEWER_CHARS: usize = 128;
const MAX_OPTION_ID_CHARS: usize = 256;
const MAX_CLIENT_MSG_ID: usize = 128;

fn id_text(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A chat's id: `chat_` and 1 to 64 of `[A-Za-z0-9_-]`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ChatId(String);
impl ChatId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
impl TryFrom<String> for ChatId {
    type Error = ChatWireError;
    fn try_from(value: String) -> Result<Self, ChatWireError> {
        let rest = value.strip_prefix("chat_").ok_or(ChatWireError::Id)?;
        if rest.is_empty() || rest.len() > 64 || !id_text(rest) {
            return Err(ChatWireError::Id);
        }
        Ok(Self(value))
    }
}
impl fmt::Display for ChatId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl<'de> Deserialize<'de> for ChatId {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::try_from(String::deserialize(d)?).map_err(D::Error::custom)
    }
}
impl Serialize for ChatId {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

/// `i1`, `i2`, …: an item's id. Numbered in the order the daemon made them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ItemId(pub u64);
/// `p1`, `p2`, …: a permission's key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PermissionKey(pub u64);

/// `<prefix>[1-9][0-9]{0,15}`.
fn numbered(text: &str, prefix: char) -> Option<u64> {
    let digits = text.strip_prefix(prefix)?;
    let canonical = !digits.is_empty()
        && digits.len() <= 16
        && !digits.starts_with('0')
        && digits.bytes().all(|b| b.is_ascii_digit());
    canonical.then(|| digits.parse().ok()).flatten()
}
macro_rules! numbered_id {
    ($name:ident, $prefix:literal) => {
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let text = String::deserialize(d)?;
                numbered(&text, $prefix)
                    .map(Self)
                    .ok_or_else(|| D::Error::custom(ChatWireError::Id))
            }
        }
        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.collect_str(self)
            }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}{}", $prefix, self.0)
            }
        }
    };
}
numbered_id!(ItemId, 'i');
numbered_id!(PermissionKey, 'p');

/// A `seq` or a count: a safe JavaScript integer.
fn safe<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    (value <= MAX_SAFE_INTEGER)
        .then_some(value)
        .ok_or_else(|| D::Error::custom("not a safe integer"))
}
fn revision<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = safe(d)?;
    (value >= 1)
        .then_some(value)
        .ok_or_else(|| D::Error::custom("revision below 1"))
}
fn safe_opt<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    Option::<u64>::deserialize(d)?
        .map(|value| {
            (value <= MAX_SAFE_INTEGER)
                .then_some(value)
                .ok_or_else(|| D::Error::custom("not a safe integer"))
        })
        .transpose()
}
/// Present, and maybe null: zod's `.nullable()` without `.optional()`.
fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(d)
}
/// zod's `z.literal(true).optional()`: absent, or `true`.
fn only_true<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    bool::deserialize(d)?
        .then_some(true)
        .ok_or_else(|| D::Error::custom("truncated is only ever true"))
}
/// A tag that is not one of `known`: something a later daemon added. A known
/// tag here means its own fields were wrong, which stays an error.
fn later<'de, D: Deserializer<'de>>(d: D, known: &[&str]) -> Result<String, D::Error> {
    let tag = String::deserialize(d)?;
    (!known.contains(&tag.as_str()))
        .then_some(tag)
        .ok_or_else(|| D::Error::custom("a known type with the wrong fields"))
}
fn later_item<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    const KNOWN: [&str; 8] = [
        "user",
        "agent_text",
        "thought",
        "tool",
        "permission",
        "plan",
        "notice",
        "error",
    ];
    later(d, &KNOWN)
}
fn later_event<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    const KNOWN: [&str; 4] = ["item.upsert", "item.append", "chat.state", "viewer.count"];
    later(d, &KNOWN)
}
fn later_login<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    const KNOWN: [&str; 5] = [
        "subscription",
        "api_key",
        "cloud_provider",
        "signed_out",
        "unknown",
    ];
    later(d, &KNOWN)
}
fn viewer<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let text = String::deserialize(d)?;
    let chars = text.encode_utf16().count();
    (1..=MAX_VIEWER_CHARS)
        .contains(&chars)
        .then_some(text)
        .ok_or_else(|| D::Error::custom("viewer id length"))
}

/// The fields every item has.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ItemHead {
    pub id: ItemId,
    /// Bumped on every change to the item.
    #[serde(deserialize_with = "revision")]
    pub revision: u64,
    /// The event `seq` of the item's last change.
    #[serde(deserialize_with = "safe")]
    pub seq: u64,
    #[serde(deserialize_with = "safe")]
    pub turn: u64,
    /// Only in a lane snapshot: some of the item's text was cut to 32 Ki
    /// characters (`CHAT_SNAPSHOT_ITEM_TEXT_MAX_CHARS`). Appends extend the
    /// cut text, and a whole upsert replaces it.
    #[serde(default, deserialize_with = "only_true")]
    pub truncated: bool,
    /// With `truncated`: how many characters the cut fields held (`originalLength`), so the
    /// view can say how much was trimmed.
    #[serde(default, rename = "originalLength", deserialize_with = "safe_opt")]
    pub original_length: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Think,
    Fetch,
    SwitchMode,
    /// Also a kind only a later daemon knows.
    #[serde(other)]
    Other,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Cancelled,
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionOptionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
    /// Never offered: the app can't say whether it allows or denies.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDiff {
    pub path: String,
    #[serde(deserialize_with = "nullable")]
    pub old_text: Option<String>,
    pub new_text: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: PermissionOptionKind,
}
/// `agent_gone`: the agent exited while the permission waited. Whether the
/// viewer's link is down is the lane's state, not this.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PermissionState {
    Pending,
    Answered {
        #[serde(rename = "optionId")]
        option_id: String,
        #[serde(deserialize_with = "viewer")]
        by: String,
    },
    Cancelled,
    AgentGone,
    /// Not `Pending`, so it takes no answer.
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct PlanEntry {
    pub content: String,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserItem {
    #[serde(flatten)]
    pub head: ItemHead,
    pub text: String,
    #[serde(deserialize_with = "nullable")]
    pub client_msg_id: Option<String>,
    #[serde(deserialize_with = "viewer")]
    pub by: String,
}
/// `agent_text`, `thought`, `notice` and `error`: text the item shows.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct TextItem {
    #[serde(flatten)]
    pub head: ItemHead,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolItem {
    #[serde(flatten)]
    pub head: ItemHead,
    pub tool_call_id: String,
    pub kind: ToolKind,
    pub title: String,
    pub status: ToolStatus,
    /// The tool's input as the agent sent it (`z.unknown()`).
    #[serde(default)]
    pub input: serde_json::Value,
    pub output: String,
    pub diff: Vec<ToolDiff>,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionItem {
    #[serde(flatten)]
    pub head: ItemHead,
    pub key: PermissionKey,
    #[serde(deserialize_with = "nullable")]
    pub tool_call_id: Option<String>,
    pub title: String,
    pub detail: String,
    pub options: Vec<PermissionOption>,
    pub state: PermissionState,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct PlanItem {
    #[serde(flatten)]
    pub head: ItemHead,
    pub entries: Vec<PlanEntry>,
}

/// An item of a type only a later daemon knows.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct LaterItem {
    #[serde(flatten)]
    pub head: ItemHead,
    #[serde(rename = "type", deserialize_with = "later_item")]
    pub kind: String,
}

/// One entry of a chat's transcript.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatItem {
    User(UserItem),
    AgentText(TextItem),
    Thought(TextItem),
    Tool(ToolItem),
    Permission(PermissionItem),
    Plan(PlanItem),
    Notice(TextItem),
    Error(TextItem),
    #[serde(untagged)]
    Later(LaterItem),
}
impl ChatItem {
    pub fn head(&self) -> &ItemHead {
        match self {
            Self::User(item) => &item.head,
            Self::AgentText(item)
            | Self::Thought(item)
            | Self::Notice(item)
            | Self::Error(item) => &item.head,
            Self::Tool(item) => &item.head,
            Self::Permission(item) => &item.head,
            Self::Plan(item) => &item.head,
            Self::Later(item) => &item.head,
        }
    }
    pub fn id(&self) -> ItemId {
        self.head().id
    }
    /// Streamed text arrives as `item.append` on two of the kinds this app
    /// knows. A later kind may stream too: its text is not kept.
    pub(super) fn streamed_text(&mut self) -> Option<(&mut ItemHead, Option<&mut String>)> {
        match self {
            Self::AgentText(item) | Self::Thought(item) => {
                Some((&mut item.head, Some(&mut item.text)))
            }
            Self::Later(item) => Some((&mut item.head, None)),
            _ => None,
        }
    }
    /// The bytes of text this item holds, for the store's bound.
    pub(super) fn weight(&self) -> usize {
        const FIXED: usize = 64;
        FIXED
            + match self {
                Self::User(item) => item.text.len(),
                Self::AgentText(item)
                | Self::Thought(item)
                | Self::Notice(item)
                | Self::Error(item) => item.text.len(),
                Self::Tool(item) => {
                    item.title.len()
                        + item.output.len()
                        + item.input.to_string().len()
                        + item
                            .diff
                            .iter()
                            .map(|d| {
                                d.path.len()
                                    + d.old_text.as_ref().map_or(0, String::len)
                                    + d.new_text.len()
                            })
                            .sum::<usize>()
                }
                Self::Permission(item) => {
                    item.title.len()
                        + item.detail.len()
                        + item.options.iter().map(|o| o.name.len()).sum::<usize>()
                }
                Self::Plan(item) => item.entries.iter().map(|e| e.content.len()).sum(),
                Self::Later(_) => 0,
            }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatPhase {
    Starting,
    Idle,
    Running,
    Waiting,
    Stopping,
    Stopped,
    Failed,
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChatHarness {
    ClaudeCode,
    Custom,
    /// An agent only a later daemon knows. The app never asks for it.
    #[serde(other, skip_serializing)]
    Unknown,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TitleSource {
    Default,
    FirstMessage,
    Agent,
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ChatTitle {
    pub text: String,
    pub source: TitleSource,
}
/// Which login the agent runs under; `label` is what the app shows as is.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoginReport {
    Subscription {
        #[serde(deserialize_with = "nullable")]
        plan: Option<String>,
        label: String,
    },
    ApiKey {
        label: String,
    },
    CloudProvider {
        provider: String,
        label: String,
    },
    SignedOut {
        label: String,
    },
    Unknown {
        reason: String,
        label: String,
    },
    /// A login only a later daemon knows; its label says enough.
    #[serde(untagged)]
    Later {
        #[serde(rename = "kind", deserialize_with = "later_login")]
        kind: String,
        label: String,
    },
}
impl LoginReport {
    pub fn label(&self) -> &str {
        match self {
            Self::Subscription { label, .. }
            | Self::ApiKey { label }
            | Self::CloudProvider { label, .. }
            | Self::SignedOut { label }
            | Self::Unknown { label, .. }
            | Self::Later { label, .. } => label,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Usage {
    pub used: f64,
    pub size: f64,
}
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStatus {
    pub phase: ChatPhase,
    pub harness: ChatHarness,
    pub title: ChatTitle,
    #[serde(deserialize_with = "nullable")]
    pub login: Option<LoginReport>,
    #[serde(deserialize_with = "nullable")]
    pub last_stop_reason: Option<StopReason>,
    #[serde(deserialize_with = "nullable")]
    pub mode: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub usage: Option<Usage>,
}

/// An event with a `seq`; `seq` rises by exactly one per event in a chat.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "type")]
pub enum LoggedEvent {
    #[serde(rename = "item.upsert")]
    Upsert {
        #[serde(deserialize_with = "safe")]
        seq: u64,
        item: ChatItem,
    },
    #[serde(rename = "item.append")]
    Append {
        #[serde(deserialize_with = "safe")]
        seq: u64,
        id: ItemId,
        #[serde(deserialize_with = "revision")]
        revision: u64,
        text: String,
    },
    #[serde(rename = "chat.state")]
    State {
        #[serde(deserialize_with = "safe")]
        seq: u64,
        status: ChatStatus,
    },
    /// An event only a later daemon knows: it counts, and changes nothing.
    #[serde(untagged)]
    Later {
        #[serde(deserialize_with = "safe")]
        seq: u64,
        #[serde(rename = "type", deserialize_with = "later_event")]
        kind: String,
    },
}
impl LoggedEvent {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Upsert { seq, .. }
            | Self::Append { seq, .. }
            | Self::State { seq, .. }
            | Self::Later { seq, .. } => *seq,
        }
    }
}
/// A live event: a logged one, or the live-only viewer count.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum LiveEvent {
    Logged(Box<LoggedEvent>),
    /// A live-only event of a later daemon, without a `seq`: ignored. Before the
    /// viewer count, whose own `type` serde does not check.
    Later {
        #[serde(rename = "type", deserialize_with = "later_event")]
        kind: String,
    },
    ViewerCount(ViewerCount),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename = "viewer.count")]
pub struct ViewerCount {
    #[serde(deserialize_with = "safe")]
    pub count: u64,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSnapshot {
    pub version: u64,
    pub chat_id: ChatId,
    #[serde(deserialize_with = "safe")]
    pub seq: u64,
    pub status: ChatStatus,
    pub items: Vec<ChatItem>,
    /// Older items the daemon left out to keep the snapshot under its cap.
    #[serde(deserialize_with = "safe")]
    pub omitted_items: u64,
}

/// Why a chat's history can't be saved now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SavingProblem {
    DiskFull,
    NotAllowed,
    FolderGone,
    /// Any other reason, a later daemon's too.
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscribeRefusal {
    UnknownChat,
    TooManySubscriptions,
    #[serde(other)]
    Unknown,
}
/// Why the daemon refused a command; nothing changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandRefusal {
    UnknownChat,
    Unsupported,
    Empty,
    NotStarted,
    AgentGone,
    Closed,
    Idle,
    UnknownPermission,
    AlreadyAnswered,
    NotPending,
    UnknownOption,
    NotAllowed,
    /// Refused for a reason only a later daemon knows.
    #[serde(other)]
    Unknown,
}

/// What the daemon sends on the lane.
#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "type")]
pub(super) enum ServerFrame {
    #[serde(rename = "ready")]
    Ready(Ready),
    #[serde(rename = "snapshot")]
    Snapshot(SnapshotFrame),
    #[serde(rename = "catchup")]
    Catchup(CatchupFrame),
    #[serde(rename = "event")]
    Event(EventFrame),
    #[serde(rename = "history.saving")]
    Saving(SavingFrame),
    #[serde(rename = "subscribe.refused")]
    SubscribeRefused(SubscribeRefusedFrame),
    #[serde(rename = "result")]
    Result(ResultFrame),
    #[serde(rename = "refused")]
    Refused(RefusedFrame),
    /// A later daemon's frame this app does not know: ignored.
    #[serde(other)]
    Unknown,
}
#[derive(Debug, PartialEq, Deserialize)]
pub(super) struct Ready {
    pub(super) version: u64,
    pub(super) features: Vec<String>,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotFrame {
    pub(super) chat_id: ChatId,
    pub(super) snapshot: ChatSnapshot,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatchupFrame {
    pub(super) chat_id: ChatId,
    #[serde(deserialize_with = "safe")]
    pub(super) after_seq: u64,
    pub(super) events: Vec<LoggedEvent>,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EventFrame {
    pub(super) chat_id: ChatId,
    pub(super) event: LiveEvent,
}
/// Whether the chat's history is being saved; `None` when it is.
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavingFrame {
    pub(super) chat_id: ChatId,
    pub(super) problem: Option<SavingProblem>,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SubscribeRefusedFrame {
    pub(super) chat_id: ChatId,
    pub(super) reason: SubscribeRefusal,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ResultFrame {
    pub(super) request_id: RequestId,
    /// The turn a prompt started.
    #[serde(default, deserialize_with = "safe_opt")]
    pub(super) turn: Option<u64>,
}
#[derive(Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RefusedFrame {
    pub(super) request_id: RequestId,
    pub(super) reason: CommandRefusal,
}

/// A command's id on one lane: `r1`, `r2`, …
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct RequestId(pub u64);
impl<'de> Deserialize<'de> for RequestId {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = String::deserialize(d)?;
        // Only ids this app made can match; any other one is still a valid frame.
        let id = text
            .strip_prefix('r')
            .filter(|digits| !digits.starts_with('0') && digits.len() <= 19)
            .and_then(|digits| digits.parse().ok())
            .unwrap_or(0);
        if text.is_empty() || text.len() > 64 || !id_text(&text) {
            return Err(D::Error::custom(ChatWireError::Id));
        }
        Ok(Self(id))
    }
}
impl Serialize for RequestId {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&format_args!("r{}", self.0))
    }
}

/// What a viewer may ask of a chat. `Prompt` during a turn steers it (the
/// daemon denies a waiting permission and cancels the turn first).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatCommand {
    #[serde(rename_all = "camelCase")]
    Prompt {
        client_msg_id: String,
        text: String,
    },
    Cancel,
    #[serde(rename_all = "camelCase")]
    Answer {
        key: PermissionKey,
        option_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SetMode {
        mode_id: String,
    },
    ForceStop,
    Close,
    Resume,
}
impl ChatCommand {
    /// A prompt with a fresh `clientMsgId`, which the chat's `user` item echoes.
    pub fn prompt(text: impl Into<String>) -> Self {
        Self::Prompt {
            client_msg_id: format!("m{}", uuid::Uuid::new_v4().simple()),
            text: text.into(),
        }
    }
    /// The bounds the daemon checks, so a command it would refuse or close
    /// the lane over never leaves the app.
    pub(super) fn check(&self) -> Result<(), ChatWireError> {
        let bounded = |text: &str, max: usize| {
            let units = text.encode_utf16().count();
            units >= 1 && units <= max
        };
        let ok = match self {
            Self::Prompt {
                client_msg_id,
                text,
            } => {
                !client_msg_id.is_empty()
                    && client_msg_id.len() <= MAX_CLIENT_MSG_ID
                    && id_text(client_msg_id)
                    && bounded(text, MAX_PROMPT_UTF16)
            }
            Self::Answer { option_id, .. } => bounded(option_id, MAX_OPTION_ID_CHARS),
            Self::SetMode { mode_id } => bounded(mode_id, MAX_OPTION_ID_CHARS),
            Self::Cancel | Self::ForceStop | Self::Close | Self::Resume => true,
        };
        ok.then_some(()).ok_or(ChatWireError::Command)
    }
}

/// What the app sends on the lane.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(super) enum ClientFrame<'a> {
    Hello {
        version: u64,
    },
    #[serde(rename_all = "camelCase")]
    Subscribe {
        chat_id: &'a ChatId,
        /// The last seq this viewer applied, or null for a first open.
        after_seq: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Unsubscribe {
        chat_id: &'a ChatId,
    },
    #[serde(rename_all = "camelCase")]
    Command {
        request_id: RequestId,
        chat_id: &'a ChatId,
        command: &'a ChatCommand,
    },
}
impl ClientFrame<'_> {
    /// The frame's JSON, refused when the daemon would close the lane over it.
    pub(super) fn encode(&self) -> Result<String, ChatWireError> {
        let text = serde_json::to_string(self).map_err(|_| ChatWireError::Command)?;
        (text.len() <= MAX_CLIENT_FRAME_BYTES)
            .then_some(text)
            .ok_or(ChatWireError::TooLarge)
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum ChatWireError {
    #[error("chat frame is not valid JSON of a known shape")]
    Malformed,
    #[error("chat ready frame names another version or lacks a feature")]
    Version,
    #[error("chat id is not of the contract's form")]
    Id,
    #[error("chat command is outside the contract's bounds")]
    Command,
    #[error("chat command frame is larger than the daemon accepts")]
    TooLarge,
}

/// True when the capabilities answer offers chat lane v1 with subscriptions
/// and commands. An older daemon has no `chatLane` field: no lane.
pub(super) fn offers_lane(bytes: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Response {
        status: String,
        capabilities: Capabilities,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Capabilities {
        #[serde(default)]
        chat_lane: Option<Offer>,
    }
    #[derive(Deserialize)]
    struct Offer {
        version: u64,
        path: String,
        features: Vec<String>,
    }
    serde_json::from_slice::<Response>(bytes).is_ok_and(|response| {
        response.status == "ok"
            && response.capabilities.chat_lane.is_some_and(|offer| {
                offer.version == VERSION && offer.path == PATH && has_features(&offer.features)
            })
    })
}
fn has_features(features: &[String]) -> bool {
    FEATURES
        .iter()
        .all(|want| features.iter().any(|f| f == want))
}

/// Reads one text frame from the daemon.
pub(super) fn receive(text: &str) -> Result<ServerFrame, ChatWireError> {
    let frame: ServerFrame = serde_json::from_str(text).map_err(|_| ChatWireError::Malformed)?;
    match &frame {
        ServerFrame::Ready(ready) if ready.version != VERSION || !has_features(&ready.features) => {
            Err(ChatWireError::Version)
        }
        ServerFrame::Snapshot(frame)
            if frame.snapshot.version != VERSION || frame.snapshot.chat_id != frame.chat_id =>
        {
            Err(ChatWireError::Malformed)
        }
        _ => Ok(frame),
    }
}

#[cfg(test)]
#[path = "chat_wire_tests.rs"]
mod tests;
