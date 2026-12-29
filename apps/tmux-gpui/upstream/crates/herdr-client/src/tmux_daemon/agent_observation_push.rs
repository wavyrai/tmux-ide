//! A pushed `agents.changed` observation (card #979): one session's agent
//! rows with each pane's proofs already resolved by the daemon. Checked by
//! the same rules as a read's; anything else retires the lane.
use super::super::later_rows::readable;
use super::wire::{self, AgentActivity, ObservedHarness};
use super::{
    AgentObservation, ObservedAgent, ObservedChat, ObservedNativePane, ObservedPaneEndpoint,
    ObservedTeam,
};
use crate::tmux_handoff::ServerScope;
use serde::Deserialize;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    project_name: String,
    agents: Vec<serde_json::Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    id: String,
    name: String,
    harness: ObservedHarness,
    activity: AgentActivity,
    #[serde(deserialize_with = "wire::required_option")]
    pane_id: Option<String>,
    attention: bool,
    #[serde(deserialize_with = "wire::required_option")]
    window_resource_id: Option<String>,
    #[serde(deserialize_with = "wire::proof")]
    native_identity: Option<ObservedNativePane>,
    #[serde(deserialize_with = "wire::proof")]
    interaction_endpoint: Option<ObservedPaneEndpoint>,
    #[serde(default, deserialize_with = "wire::present")]
    team: Option<ObservedTeam>,
    #[serde(default)]
    chat: Option<ObservedChat>,
}
/// The observation of `live` in `workspace` on `scope`, or `None` for a
/// `null` one (the daemon could not build it: read that session), or one
/// with agents of which this app can read none (#1190).
pub(in crate::tmux_daemon) fn pushed_observation(
    value: serde_json::Value,
    scope: &ServerScope,
    live: &str,
    workspace: &str,
) -> Result<Option<AgentObservation>, super::Error> {
    let fail = || super::Error::ResourceFormat;
    if !super::valid_target(live, workspace) {
        return Err(fail());
    }
    if value.is_null() {
        return Ok(None);
    }
    let observation: Observation = serde_json::from_value(value).map_err(|_| fail())?;
    if !wire::display(&observation.project_name, 160) || observation.agents.len() > 64 {
        return Err(fail());
    }
    let valid = |a: &Agent| wire::valid_agent(&a.id, &a.name, a.team.as_ref());
    let Some(agents) = readable("agents", observation.agents, valid) else {
        return Ok(None);
    };
    let mut ids = BTreeSet::new();
    let mut panes = BTreeSet::new();
    for a in &agents {
        if !ids.insert(&a.id) {
            return Err(fail());
        }
        let Some(pane) = &a.pane_id else {
            // No pane: nothing can prove one.
            if a.window_resource_id.is_some()
                || a.native_identity.is_some()
                || a.interaction_endpoint.is_some()
            {
                return Err(fail());
            }
            continue;
        };
        if !wire::semantic(pane) || !panes.insert(pane) {
            return Err(fail());
        }
        if a.window_resource_id
            .as_ref()
            .is_some_and(|id| !wire::digest(id, "terminal-window.", 20))
            || a.native_identity.as_ref().is_some_and(|n| !wire::native(n))
        {
            return Err(fail());
        }
        if let Some(e) = &a.interaction_endpoint
            && (e.kind != "pane"
                || !wire::uuid(&e.environment_id)
                || !wire::uuid(&e.pane_lifetime_id)
                || &e.server_scope != scope
                || e.workspace_name != workspace
                || &e.semantic_pane_id != pane
                || !crate::tmux_stream::valid_pane(&e.semantic_pane_id))
        {
            return Err(fail());
        }
    }
    Ok(Some(AgentObservation {
        scope: scope.clone(),
        live_session_id: live.into(),
        workspace_name: workspace.into(),
        project_name: observation.project_name,
        agents: agents
            .into_iter()
            .map(|a| ObservedAgent {
                id: a.id,
                name: a.name,
                harness: a.harness,
                activity: a.activity,
                attention: a.attention,
                pane_id: a.pane_id,
                window_id: a.window_resource_id,
                native_identity: a.native_identity,
                interaction_endpoint: a.interaction_endpoint,
                team: a.team,
                chat: a.chat,
            })
            .collect(),
    }))
}
