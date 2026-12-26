//! Saving and finding a reader's place in the history: one request to the owner
//! at a time, next to the link's other work.
use super::*;

impl Local {
    pub(super) fn history(
        &mut self,
        id: String,
        request: u64,
        operation_id: u64,
        body: String,
    ) -> Result<(), Error> {
        let validated = (|| {
            let route = self
                .active
                .as_ref()
                .filter(|r| r.id == id && r.request == request)
                .ok_or(herdr_client::tmux_daemon::Error::Retired)?;
            let body = herdr_client::tmux_history::AnchorRequest::parse(body.as_bytes())
                .map_err(herdr_client::tmux_daemon::Error::History)?;
            let identity = body.identity();
            if body.live_session_id() != route.target.live
                || identity.0 != route.workspace
                || identity.2 != route.target.scope.generation
                || self.state.selected_pane.as_deref() != Some(identity.1)
            {
                return Err(herdr_client::tmux_daemon::Error::Retired);
            }
            Ok((route.target.scope.clone(), body))
        })();
        match validated {
            Ok((scope, body)) => {
                // Only the newest place counts: it replaces one that still waits.
                self.waiting_history = Some(Stage::History {
                    scope,
                    id,
                    request,
                    operation_id,
                    body,
                });
                self.start_waiting_history();
                Ok(())
            }
            Err(error) => self.emit(Incoming::History(Response::from_native(
                id,
                request,
                operation_id,
                Err(error),
            ))),
        }
    }
    /// Sends the place that waited for the link's other work, unless its pane or
    /// its session is no longer the open one.
    pub(super) fn start_waiting_history(&mut self) {
        if self.stage.is_none()
            && let Some(waiting) = self.waiting_history.take()
            && let Stage::History { id, request, .. } = &waiting
            && (self.active.as_ref()).is_some_and(|r| &r.id == id && r.request == *request)
        {
            self.stage = Some(waiting);
        }
    }
}

#[cfg(test)]
#[path = "browser_native_local_history_tests.rs"]
mod tests;
