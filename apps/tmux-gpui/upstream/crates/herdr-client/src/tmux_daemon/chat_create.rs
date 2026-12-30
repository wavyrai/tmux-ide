//! New chat (#922): the daemon action `workspace.chat.create` starts an agent
//! chat in a new pane beside the one the app shows. One POST under one
//! operation id. The daemon replays a held id, so a caller that does try again
//! must reuse it. This module never retries: an answer that never came is
//! reported as uncertain, because the agent may already be starting.
use super::{CatalogSource, ChatId, Error};
use std::{
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};
use uuid::Uuid;

const PATH: &str = "api/v2/action/workspace.chat.create";
/// Starting the agent can take several seconds before the daemon answers.
const TIMEOUT: Duration = Duration::from_secs(60);
const MAX_RESPONSE: usize = 16 * 1024;
const MAX_MESSAGE: usize = 300;

/// Whether a daemon of this product version runs agent chats: the release
/// that has the chat lane (#892), or the dev try-out's preview of it.
pub fn serves_chat(product_version: Option<&str>) -> bool {
    super::capability::knows_chat_lane(product_version)
}

/// The pane a new chat opens beside: a tmux id (`%12`), or the daemon's
/// semantic pane id (what the app's panes carry) in its workspace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatCreate {
    pub workspace_name: String,
    pub pane: String,
    pub placement: ChatPlacement,
}

/// Where the chat opens: split beside the pane, in a new window, or in the
/// pane itself (`Here`: the pane becomes the chat and keeps its id).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatPlacement {
    Right,
    Down,
    Window,
    Here,
}
impl ChatPlacement {
    fn wire(self) -> &'static str {
        match self {
            Self::Right => "right",
            Self::Down => "down",
            Self::Window => "window",
            Self::Here => "here",
        }
    }
}

/// The daemon's receipt: the chat, the semantic id it stamped on the new
/// pane, and the tmux pane, session and window it opened in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatedChat {
    pub chat_id: ChatId,
    pub semantic_pane_id: String,
    pub pane: String,
    pub session: String,
    pub window: String,
}

/// The refusal codes the daemon sends for this action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalCode {
    /// No agent is installed on the machine.
    HarnessUnavailable,
    /// The daemon does not run agent chats.
    WorkspaceUnavailable,
    BadRequest,
    PaneCreationFailed,
    Other,
}
impl RefusalCode {
    fn parse(code: &str) -> Self {
        match code {
            "harness_unavailable" => Self::HarnessUnavailable,
            "workspace_unavailable" => Self::WorkspaceUnavailable,
            "bad_request" | "validation_failed" => Self::BadRequest,
            "pane_creation_failed" => Self::PaneCreationFailed,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ChatCreateError {
    #[error("the pane cannot be named in a chat request")]
    Input,
    /// Nothing reached the daemon.
    #[error("the daemon could not be reached; the chat did not start")]
    NotSent(#[source] Error),
    /// The daemon answered and started nothing. `message` is the daemon's,
    /// bounded and free of control characters, for display only.
    #[error("the daemon refused the chat")]
    Refused { code: RefusalCode, message: String },
    /// The daemon turned the request down before running it (HTTP 4xx).
    #[error("the daemon turned the request down with HTTP {0}")]
    Status(u16),
    /// The request may have reached the daemon, and no answer came that
    /// says what happened. The chat may have started.
    #[error("the chat's outcome is unknown")]
    Uncertain {
        operation_id: Uuid,
        #[source]
        source: Error,
    },
}

impl CatalogSource {
    /// Starts a Claude Code chat to the right of `request.pane`. Blocking:
    /// run it off the UI thread.
    pub fn create_chat(
        &self,
        operation_id: Uuid,
        request: &ChatCreate,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<CreatedChat, ChatCreateError> {
        let body = body(request)?;
        let owner = self.discover(cancelled).map_err(ChatCreateError::NotSent)?;
        if !serves_chat(Some(owner.product_version())) {
            return Err(ChatCreateError::Refused {
                code: RefusalCode::WorkspaceUnavailable,
                message: "This machine's daemon does not run agent chats.".into(),
            });
        }
        let operation = operation_id.to_string();
        match owner.post_resource_with_options(
            PATH,
            &body,
            &[("X-Tmux-Ide-Operation-Id", &operation)],
            TIMEOUT,
        ) {
            Ok(bytes) => parse(&bytes, operation_id),
            Err(Error::RequestStatus(status)) if (400..500).contains(&status) => {
                Err(ChatCreateError::Status(status))
            }
            Err(source) => Err(ChatCreateError::Uncertain {
                operation_id,
                source,
            }),
        }
    }
}

fn tmux_pane(pane: &str) -> bool {
    pane.strip_prefix('%')
        .is_some_and(|n| !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit()))
}

pub(super) fn body(request: &ChatCreate) -> Result<Vec<u8>, ChatCreateError> {
    let target = if tmux_pane(&request.pane) {
        serde_json::json!({"pane": request.pane})
    } else if crate::tmux_stream::valid_pane(&request.pane)
        && super::create_pane::workspace(&request.workspace_name)
    {
        serde_json::json!({
            "workspaceName": request.workspace_name,
            "semanticPaneId": request.pane,
        })
    } else {
        return Err(ChatCreateError::Input);
    };
    serde_json::to_vec(&serde_json::json!({
        "target": target,
        "harness": "claude-code",
        "placement": request.placement.wire(),
    }))
    .map_err(|_| ChatCreateError::Input)
}

/// A later daemon may add a field, which is left out (#1245).
#[derive(serde::Deserialize)]
struct Envelope {
    ok: bool,
    #[serde(default)]
    result: Option<Receipt>,
    #[serde(default)]
    error: Option<Refusal>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    chat_id: ChatId,
    semantic_pane_id: String,
    pane: String,
    session: String,
    window: String,
}
#[derive(serde::Deserialize)]
struct Refusal {
    code: String,
    #[serde(default)]
    message: Option<String>,
}

fn numbered(value: &str, sigil: char) -> bool {
    value
        .strip_prefix(sigil)
        .is_some_and(|n| !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit()))
}

fn message(text: Option<String>) -> String {
    text.map(|t| t.trim().to_owned())
        .filter(|t| {
            !t.is_empty() && t.chars().count() <= MAX_MESSAGE && !t.chars().any(char::is_control)
        })
        .unwrap_or_else(|| "The daemon could not start the chat.".into())
}

/// A receipt that does not read is uncertain: the daemon answered 200, so
/// the chat may have started.
pub(super) fn parse(bytes: &[u8], operation_id: Uuid) -> Result<CreatedChat, ChatCreateError> {
    let uncertain = || ChatCreateError::Uncertain {
        operation_id,
        source: Error::ResourceFormat,
    };
    if bytes.len() > MAX_RESPONSE {
        return Err(uncertain());
    }
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| uncertain())?;
    match envelope {
        Envelope {
            ok: true,
            result: Some(r),
            error: None,
        } if numbered(&r.pane, '%')
            && numbered(&r.session, '$')
            && numbered(&r.window, '@')
            && crate::tmux_stream::valid_pane(&r.semantic_pane_id) =>
        {
            Ok(CreatedChat {
                chat_id: r.chat_id,
                semantic_pane_id: r.semantic_pane_id,
                pane: r.pane,
                session: r.session,
                window: r.window,
            })
        }
        Envelope {
            ok: false,
            result: None,
            error: Some(refusal),
        } => Err(ChatCreateError::Refused {
            code: RefusalCode::parse(&refusal.code),
            message: message(refusal.message),
        }),
        _ => Err(uncertain()),
    }
}

#[cfg(test)]
#[path = "chat_create_tests.rs"]
mod tests;
