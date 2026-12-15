//! Card #979: a daemon granted `agents` pushes one session's rows when they
//! change. They replace that session's rows with no read, and nothing asks
//! every session to be read again. A push without rows reads that session
//! only.
use super::*;
use herdr_client::tmux_daemon::PushedAgents;

impl Gate {
    /// Session rows `agents` pushed by `machine`'s daemon `identity`. A
    /// session not shown is ignored.
    pub(in crate::tmux_snapshot) fn pushed_rows(
        &mut self,
        machine: &str,
        identity: &CatalogIdentity,
        agents: PushedAgents,
    ) {
        if !self.enabled {
            return;
        }
        let Some(slot) = self.slots.iter_mut().find(|slot| {
            let c = &slot.context;
            c.machine == machine
                && &c.catalog_identity == identity
                && c.scope == agents.scope
                && c.live == agents.live_session_id
                && c.workspace.as_deref() == Some(agents.workspace_name.as_str())
                && c.readable
        }) else {
            return;
        };
        let key = slot.context.key.clone();
        let Some(observation) = agents.observation else {
            self.reread.insert(key);
            return;
        };
        // A read of this session still running started before the push.
        self.pushed_keys.insert(key.clone());
        self.reread.remove(&key);
        if matches!(&slot.observed, Observed::Ready(old) if *old == observation) && !slot.last_known
        {
            return;
        }
        slot.observed = Observed::Ready(observation);
        slot.last_known = false;
        if slot.epoch.is_none() {
            slot.epoch = self.epoch;
        }
        self.push_changed = true;
    }
    /// The reads for the sessions a push came without rows for, and no other.
    pub(super) fn reread_requests(&self) -> Vec<AgentObservationRequest> {
        self.requests(false)
            .into_iter()
            .filter(|request| self.reread.contains(&request.key))
            .collect()
    }
}

#[cfg(test)]
#[path = "browser_native_local_agents_push_tests.rs"]
mod tests;
