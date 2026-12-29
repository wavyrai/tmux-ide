//! Decode only the observation projection; unrelated shell UI fields are not
//! retained or interpreted. An agent or terminal this app can't read is left
//! out (#1190); what proves which pane an agent is in stays exact.
use super::super::later_rows::readable;
use super::*;
use std::collections::BTreeSet;
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentActivity {
    Idle,
    Running,
    Waiting,
    Complete,
    Failed,
    Disconnected,
    /// One a later daemon added.
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ObservedHarness {
    Codex,
    ClaudeCode,
    Custom,
    /// One a later daemon added.
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TeamSource {
    Manual,
    ClaudeCode,
    /// One a later daemon added.
    #[serde(other)]
    Unknown,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedTeam {
    pub id: String,
    pub name: String,
    pub source: TeamSource,
}
/// A chat pane's facts the sidebar wire does not carry (#896): the waiting
/// permission's title while it is blocked, "Agent exited" when its agent
/// failed, otherwise none.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedChat {
    #[serde(deserialize_with = "required_option")]
    pub status_text: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedNativePane {
    pub server_epoch: String,
    pub pane_birth_id: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedPaneEndpoint {
    pub(super) kind: String,
    pub environment_id: String,
    pub server_scope: ServerScope,
    pub pane_lifetime_id: String,
    pub workspace_name: String,
    pub semantic_pane_id: String,
}
#[derive(Deserialize)]
pub(super) struct Envelope {
    pub version: u8,
    pub server: ServerScope,
    pub resource: Resource,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Resource {
    pub project: Project,
    pub workspace: Workspace,
    pub terminal_inventory: Inventory,
}
#[derive(Deserialize)]
pub(super) struct Project {
    pub name: String,
}
#[derive(Deserialize)]
pub(super) struct Workspace {
    pub sidebar: Sidebar,
}
#[derive(Deserialize)]
pub(super) struct Sidebar {
    pub agents: Vec<serde_json::Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Agent {
    pub id: String,
    pub name: String,
    pub harness: ObservedHarness,
    pub activity: AgentActivity,
    #[serde(deserialize_with = "required_option")]
    pub pane_id: Option<String>,
    pub attention: bool,
    #[serde(default, deserialize_with = "present")]
    pub team: Option<ObservedTeam>,
    #[serde(default)]
    pub chat: Option<ObservedChat>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Inventory {
    #[serde(deserialize_with = "required_option")]
    active_resource_id: Option<String>,
    pub resources: Vec<serde_json::Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Terminal {
    pub id: String,
    title: String,
    kind: Kind,
    active: bool,
    pub attachability: Attachability,
    #[serde(deserialize_with = "proof")]
    pub interaction_endpoint: Option<ObservedPaneEndpoint>,
    #[serde(deserialize_with = "proof")]
    pub native_identity: Option<ObservedNativePane>,
    #[serde(default, deserialize_with = "present")]
    pub window_resource_id: Option<String>,
}
#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Terminal,
    Agent,
    #[serde(other)]
    Unknown,
}
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(super) enum Attachability {
    Available {
        #[serde(rename = "semanticPaneId")]
        semantic_pane_id: String,
    },
    /// Whatever the reason.
    Unavailable,
    /// A status a later daemon added: this app can't tell that it may attach,
    /// so it doesn't.
    #[serde(other)]
    Unknown,
}
/// What proves which pane an agent is in. Exact (#1190): a field this app does
/// not know may be what tells two panes apart. So such a proof reads as none,
/// and the agent is shown but not opened.
pub(super) fn proof<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    d: D,
) -> Result<Option<T>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(d)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}
pub(super) fn required_option<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(d)
}
pub(super) fn uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok()
}
pub(super) fn display(s: &str, max: usize) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= max
}
pub(super) fn semantic(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}
pub(super) fn workspace(s: &str) -> bool {
    display(s, 160) && !s.contains(['\0', '\r', '\n'])
}
pub(super) fn live_id(s: &str) -> bool {
    digest(s, "live-session.", 20)
}
pub(super) fn digest(s: &str, prefix: &str, n: usize) -> bool {
    s.strip_prefix(prefix).is_some_and(|s| {
        s.len() == n
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
/// What the app keeps of a shell read, once it holds together.
pub(super) struct Rows {
    pub agents: Vec<Agent>,
    pub terminals: Vec<Terminal>,
}
impl Agent {
    pub(super) fn valid(&self) -> bool {
        valid_agent(&self.id, &self.name, self.team.as_ref())
    }
}
pub(super) fn valid_agent(id: &str, name: &str, team: Option<&ObservedTeam>) -> bool {
    semantic(id) && display(name, 160) && team.is_none_or(valid_team)
}
impl Resource {
    pub(super) fn rows(self, scope: &ServerScope, workspace_name: &str) -> Result<Rows, Error> {
        let fail = || Error::ResourceFormat;
        let inventory = self.terminal_inventory;
        let agents = self.workspace.sidebar.agents;
        if !display(&self.project.name, 160) || agents.len() > 64 || inventory.resources.len() > 512
        {
            return Err(fail());
        }
        // An agent may be in a terminal this app can't read: shown, not opened.
        let named: BTreeSet<String> = (inventory.resources.iter())
            .filter_map(|r| r["id"].as_str().map(str::to_owned))
            .collect();
        let terminals =
            readable("terminals", inventory.resources, |_: &Terminal| true).unwrap_or_default();
        let mut ids = BTreeSet::new();
        let mut active = None;
        for r in &terminals {
            if !semantic(&r.id) || !display(&r.title, 160) || !ids.insert(r.id.as_str()) {
                return Err(fail());
            }
            if r.active && active.replace(&r.id).is_some() {
                return Err(fail());
            }
            match &r.attachability {
                Attachability::Available { semantic_pane_id } => {
                    if semantic_pane_id != &r.id
                        || !crate::tmux_stream::valid_pane(semantic_pane_id)
                    {
                        return Err(fail());
                    }
                }
                Attachability::Unavailable => {
                    if r.window_resource_id.is_some() {
                        return Err(fail());
                    }
                }
                // Its other fields may mean something new with it.
                Attachability::Unknown => {}
            }
            if r.window_resource_id
                .as_ref()
                .is_some_and(|id| !digest(id, "terminal-window.", 20))
            {
                return Err(fail());
            }
            if r.native_identity.as_ref().is_some_and(|n| !native(n)) {
                return Err(fail());
            }
            if let Some(e) = &r.interaction_endpoint
                && (e.kind != "pane"
                    || !uuid(&e.environment_id)
                    || !uuid(&e.pane_lifetime_id)
                    || &e.server_scope != scope
                    || e.workspace_name != workspace_name
                    || e.semantic_pane_id != r.id
                    || !crate::tmux_stream::valid_pane(&e.semantic_pane_id))
            {
                return Err(fail());
            }
        }
        let left_out = |id: &str| named.contains(id) && !ids.contains(id);
        if active != inventory.active_resource_id.as_ref()
            && !(active.is_none()
                && inventory
                    .active_resource_id
                    .as_deref()
                    .is_some_and(left_out))
        {
            return Err(fail());
        }
        let agents = readable("agents", agents, Agent::valid).ok_or_else(fail)?;
        let mut seen = BTreeSet::new();
        let mut panes = BTreeSet::new();
        for a in &agents {
            if !seen.insert(&a.id) {
                return Err(fail());
            }
            if let Some(pane) = &a.pane_id
                && (!semantic(pane)
                    || !panes.insert(pane)
                    || !(left_out(pane)
                        || terminals
                            .iter()
                            .any(|r| &r.id == pane && r.kind != Kind::Terminal)))
            {
                return Err(fail());
            }
        }
        Ok(Rows { agents, terminals })
    }
}

pub(super) fn native(n: &ObservedNativePane) -> bool {
    let birth = n.pane_birth_id.parse::<u64>().ok();
    uuid(&n.server_epoch) && birth.is_some_and(|b| b != 0 && b.to_string() == n.pane_birth_id)
}
fn valid_team(t: &ObservedTeam) -> bool {
    let valid_id = t.id.strip_prefix("team.").is_some_and(|s| {
        (16..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    });
    valid_id
        && display(&t.name, 80)
        && t.name.trim() == t.name
        && !t.name.chars().any(char::is_control)
}
pub(super) fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
