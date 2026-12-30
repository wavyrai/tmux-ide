//! Starting a session without asking a person for its name, and renaming one.
//!
//! Every daemon wants a name with a new session, and takes a folder. So the
//! app reads what is there, chooses both, and sends them ([`SessionPlan`]).
use super::{CreateOutcome, CreatedSession, EditorTarget, Error, ServerClient, session_names};
use std::time::{Duration, Instant};
use uuid::Uuid;

/// The daemon answers within a tick; a busy tmux makes it wait.
pub(super) const ANSWER_WITHIN: Duration = Duration::from_secs(10);
const RENAME_CAPABILITY_PATH: &str = "api/v2/capabilities?sessionRename=1";
/// How long a window that closed a session may still hold it.
const LET_GO_WITHIN: Duration = Duration::from_secs(2);

/// One new session. Sent again it gives the session it made, so an answer that
/// was lost can be asked for once more.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionPlan {
    pub operation_id: Uuid,
    pub name: String,
    /// The folder to start in; without one the daemon's own, a person's home.
    pub cwd: Option<String>,
}
impl ServerClient {
    /// A free name on this server, and the folder of `beside`, a pane that a
    /// person has in front of them. The name is the folder's when it is a
    /// project's and a daemon can write it. `refused` are names that turned
    /// out to be taken.
    pub fn plan_session(
        &self,
        beside: Option<&EditorTarget>,
        refused: &[String],
    ) -> Result<SessionPlan, Error> {
        // A pane that is gone or whose folder can't be read is no reason to
        // start nothing.
        let folder = beside
            .and_then(|pane| self.editor_context(pane).ok())
            .map(|context| context.directory().to_owned());
        let sessions = self.sessions()?;
        let taken = |name: &str| {
            refused.iter().any(|refused| refused == name)
                || sessions.iter().any(|session| {
                    // A renamed session's first name still leads to it.
                    let first = session.workspace_name.as_deref();
                    session.plain_name() == name
                        || session.session_name == name
                        || first.is_some_and(|first| session_names::plain_name(first) == name)
                })
        };
        let project = folder.as_deref().and_then(session_names::project);
        Ok(SessionPlan {
            operation_id: Uuid::new_v4(),
            name: session_names::free(project.as_deref(), taken),
            cwd: folder,
        })
    }
    /// The answer with the session's live id: a daemon leaves it out when it
    /// found the session there already.
    pub(super) fn created_live(&self, mut created: CreatedSession) -> CreatedSession {
        if created.live_session_id.is_none()
            && let Ok(sessions) = self.sessions()
        {
            created.live_session_id = sessions
                .into_iter()
                .find(|s| s.workspace_name.as_deref() == Some(&created.workspace_name))
                .map(|s| s.live_session_id);
        }
        created
    }
    /// Whether the daemon renames a session while another window or device
    /// works in it. Released daemons refuse that.
    pub fn renames_while_open(&self) -> Result<bool, Error> {
        #[derive(serde::Deserialize)]
        struct Response {
            capabilities: Capabilities,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Capabilities {
            #[serde(default)]
            session_rename: Option<Offer>,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Offer {
            version: u64,
            while_open: bool,
        }
        let answer = match self.daemon.post_resource(RENAME_CAPABILITY_PATH, b"{}") {
            Err(Error::RequestStatus(400..=499)) => return Ok(false),
            answer => answer?,
        };
        Ok(serde_json::from_slice::<Response>(&answer)
            .ok()
            .and_then(|response| response.capabilities.session_rename)
            .is_some_and(|offer| offer.version == 1 && offer.while_open))
    }
    /// Gives a session the name a person typed, in tmux as well. A released
    /// daemon refuses while a window works in the session; one that has just
    /// let go may still count for a moment, and any daemon can be busy. So a
    /// refusal is asked again for a while.
    pub fn rename_session(&self, live_session_id: &str, name: &str) -> Result<(), Error> {
        if name_fault(name).is_some() {
            return Err(Error::ActionInput);
        }
        // The daemon renames by workspace; a session that nobody opened yet
        // gets its one here.
        let workspace = self.open_session(live_session_id)?;
        let scope = self.scope();
        let operation_id = Uuid::new_v4();
        let body = serde_json::json!({
            "operationId": operation_id.to_string(),
            "expectedDaemonInstanceId": scope.generation,
            "intent": {
                "verb": "workspace.rename",
                "scope": "session",
                "workspaceName": workspace,
                "name": name,
            },
        })
        .to_string();
        // Without the live id: given one, a daemon renames an open session in
        // tmux, looks for it by its old name and says that it failed. The
        // open above has just checked that the workspace is this session.
        let path = format!(
            "api/v1/tmux-servers/{}/{}/mutations",
            scope.server_id, scope.generation
        );
        self.assert_current()?;
        let until = Instant::now() + LET_GO_WITHIN;
        let answer = loop {
            let answer = (self.daemon).post_resource_with_options(
                &path,
                body.as_bytes(),
                &[],
                ANSWER_WITHIN,
            );
            match answer {
                Err(Error::RequestStatus(409)) if Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(50));
                    self.assert_current()?;
                }
                Err(Error::RequestStatus(409)) if !self.renames_while_open()? => {
                    return Err(Error::OpenElsewhere);
                }
                answer => break answer?,
            }
        };
        // The daemon did something: an answer that says something else than
        // "this rename is done" leaves open what, and is not asked again.
        let expected = [
            operation_id.to_string(),
            scope.generation.clone(),
            workspace,
            "workspace.rename".into(),
            name.into(),
        ];
        renamed(&answer, &expected).map_err(|source| Error::ActionUncertain {
            operation_id,
            source: Box::new(source),
        })
    }
}
/// Reads the answer to a rename. `expected` is its operation, daemon,
/// workspace, verb and name.
fn renamed(answer: &[u8], expected: &[String; 5]) -> Result<(), Error> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Renamed {
        operation_id: String,
        daemon_instance_id: String,
        workspace_name: String,
        verb: String,
        name: String,
        outcome: String,
    }
    let answer: Renamed = serde_json::from_slice(answer).map_err(|_| Error::ResourceFormat)?;
    let done = matches!(
        answer.outcome.as_str(),
        "applied" | "unchanged" | "replayed"
    );
    let its = [
        answer.operation_id,
        answer.daemon_instance_id,
        answer.workspace_name,
        answer.verb,
        answer.name,
    ];
    if done && its == *expected {
        Ok(())
    } else {
        Err(Error::ResourceFormat)
    }
}
/// Why a session can't have a name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NameFault {
    Empty,
    /// More than 80 characters, a control character or space around it.
    Unusable,
    StartsWith(char),
    Has(char),
    /// tmux takes it for the end of a command.
    OnlySemicolon,
}
/// tmux reads these at the start of a target as something other than a name:
/// an exact match, a window, a pane, the marked pane.
const NOT_FIRST: [char; 4] = ['=', '@', '%', '~'];
/// Released daemons put the name between double quotes in a tmux command,
/// where these three mean something else.
const NOT_IN_QUOTES: [char; 3] = ['$', '\\', '"'];

/// tmux turns a dot and a colon into something else, and the daemon would lose
/// the session. The other names are ones that tmux takes and the daemon then
/// can't open.
pub fn name_fault(name: &str) -> Option<NameFault> {
    let first = name.chars().next();
    if first.is_none() {
        Some(NameFault::Empty)
    } else if name == ";" {
        Some(NameFault::OnlySemicolon)
    } else if name != name.trim()
        || name.encode_utf16().count() > 80
        || name.chars().any(char::is_control)
    {
        Some(NameFault::Unusable)
    } else if name.starts_with('-') {
        Some(NameFault::StartsWith('-'))
    } else if let Some(c) = name.chars().find(|c| ['.', ':'].contains(c)) {
        Some(NameFault::Has(c))
    } else {
        cannot_open(name)
    }
}
/// Why no released daemon opens a session that already has this name.
pub fn cannot_open(name: &str) -> Option<NameFault> {
    if let Some(c) = name.chars().find(|c| NOT_IN_QUOTES.contains(c)) {
        return Some(NameFault::Has(c));
    }
    (name.chars().next())
        .filter(|c| NOT_FIRST.contains(c))
        .map(NameFault::StartsWith)
}
impl CreatedSession {
    /// Whether a first request found its name in use: what it was given is
    /// another session, not the new one.
    pub fn name_was_taken(&self) -> bool {
        self.outcome == CreateOutcome::Adopted
    }
}
