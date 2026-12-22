//! #1022: what the sidebar still needs while a window switch keeps the old
//! window up. That preview carries no roster, badge or capability; these
//! copies are for drawing only. No target is made from them, and nothing
//! that selects, opens or types reads them.
use super::{State, home_agents};
use crate::tmux_snapshot::workspace_fleet_agents::Publication;
use herdr_client::tmux_topology::ChatBadge;
use std::collections::BTreeMap;

#[derive(Clone)]
pub(in crate::tmux_snapshot) struct Still {
    workspace: Option<home_agents::WorkspaceRoster>,
    fleet: Option<Publication>,
    home: Option<home_agents::Roster>,
    chats: BTreeMap<String, ChatBadge>,
}
impl Still {
    /// What `state` lists now.
    pub(in crate::tmux_snapshot) fn of(state: &State) -> Box<Self> {
        Box::new(Self {
            workspace: state.workspace_agents.clone(),
            fleet: (state.workspace_fleet_agents.clone())
                .filter(|p| p.request == state.request && p.valid()),
            home: state.home_agents.clone(),
            chats: state.chat_panes.clone(),
        })
    }
}
/// The rosters and badges to draw: the state's own, else the ones kept.
impl State {
    pub(in crate::tmux_snapshot) fn drawn_workspace_agents(
        &self,
    ) -> Option<&home_agents::WorkspaceRoster> {
        (self.workspace_agents.as_ref()).or_else(|| self.still.as_ref()?.workspace.as_ref())
    }
    pub(in crate::tmux_snapshot) fn drawn_fleet_agents(&self) -> Option<&Publication> {
        (self.workspace_fleet_agents.as_ref())
            .filter(|p| p.request == self.request && p.valid())
            .or_else(|| self.still.as_ref()?.fleet.as_ref())
    }
    pub(in crate::tmux_snapshot) fn drawn_home_agents(&self) -> Option<&home_agents::Roster> {
        (self.home_agents.as_ref()).or_else(|| self.still.as_ref()?.home.as_ref())
    }
    pub(in crate::tmux_snapshot) fn drawn_chat(&self, pane: &str) -> Option<&ChatBadge> {
        (self.chat_panes.get(pane)).or_else(|| self.still.as_ref()?.chats.get(pane))
    }
    /// Whether the agent rows drawn are the state's own, so they may lead
    /// somewhere.
    pub(in crate::tmux_snapshot) fn agents_selectable(&self) -> bool {
        self.still.is_none()
    }
}
