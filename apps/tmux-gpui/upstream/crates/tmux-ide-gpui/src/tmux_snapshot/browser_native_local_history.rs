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
            // A scroll faster than the answers: only the newest place counts, and
            // it replaces one that still waits or has not been sent.
            Ok((scope, body)) if matches!(self.stage, None | Some(Stage::History { .. })) => {
                if !self.submitted {
                    self.stage = None;
                }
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
            Ok(_) => self.history_failed(id, request, operation_id),
            Err(error) => self.emit(Incoming::History(Response::from_native(
                id,
                request,
                operation_id,
                Err(error),
            ))),
        }
    }
    fn history_failed(&mut self, id: String, request: u64, operation: u64) -> Result<(), Error> {
        self.emit(Incoming::History(Response::from_native(
            id,
            request,
            operation,
            Err(herdr_client::tmux_daemon::Error::Retired),
        )))
    }
    /// A person's action goes first: a place that runs or waits is dropped. The
    /// loop hears of the newest, the only one it still expects.
    pub(super) fn drop_places(&mut self) -> Result<(), Error> {
        let mut newest = self.waiting_history.take();
        if matches!(self.stage, Some(Stage::History { .. })) {
            self.worker.cancel();
            self.submitted = false;
            newest = newest.or(self.stage.take());
            self.stage = None;
        }
        match newest {
            Some(Stage::History {
                id,
                request,
                operation_id,
                ..
            }) => self.history_failed(id, request, operation_id),
            _ => Ok(()),
        }
    }
    /// Sends the place that waited for another, unless its pane or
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
