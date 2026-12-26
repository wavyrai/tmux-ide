//! Only opaque anchor tokens persist across native connection lifetimes.
use super::{Error, browser::Command, browser_direct::NativePresentation};
use herdr_client::tmux_history::{AnchorResult, Ticket, decode_result};
use serde::Deserialize;
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};
type Key = (String, String, String, String, String);
pub(super) type Cache = Rc<RefCell<BTreeMap<Key, String>>>;
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Response {
    #[serde(rename = "type")]
    kind: String,
    version: u8,
    pub id: String,
    pub request: u64,
    pub operation_id: u64,
    status: Status,
    body: Option<String>,
    #[serde(skip)]
    native_result: Option<Option<AnchorResult>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ok,
    Unsupported,
    Failed,
}
impl Response {
    pub fn from_native(
        id: String,
        request: u64,
        operation_id: u64,
        result: Result<Option<AnchorResult>, herdr_client::tmux_daemon::Error>,
    ) -> Self {
        let (status, native_result) = match result {
            Ok(result) => (Status::Ok, Some(result)),
            Err(_) => (Status::Failed, None),
        };
        Self {
            kind: "native-history-result".into(),
            version: 1,
            id,
            request,
            operation_id,
            status,
            body: None,
            native_result,
        }
    }

    #[cfg(test)]
    pub fn failed(&self) -> bool {
        matches!(self.status, Status::Failed)
    }
    pub fn parse(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.len() > 20 * 1024 {
            return Err(Error::Invalid("native history response too large"));
        }
        let value: Self = serde_json::from_slice(bytes)?;
        if value.kind != "native-history-result"
            || value.version != 1
            || uuid::Uuid::parse_str(&value.id).is_err()
            || value.request > 9_007_199_254_740_991
            || value.operation_id > 9_007_199_254_740_991
            || value.body.as_ref().is_some_and(|s| s.len() > 16 * 1024)
            || matches!(value.status, Status::Ok) != value.body.is_some()
        {
            return Err(Error::Invalid("invalid native history response"));
        }
        Ok(value)
    }
}
pub(super) struct History {
    key: Option<Key>,
    cache: Cache,
    operation: u64,
    pending: Option<(u64, Ticket, u64)>,
    /// `pending` was asked while another request ran, so it had to wait.
    waited: bool,
    /// The last answered place of this read of the history: what is kept when
    /// a newer one is given up. Gone once the reader is at the newest row.
    older: Option<String>,
    /// Captures up to this one belong to an earlier read, or another pane.
    before: u64,
    restore: Option<String>,
}
impl History {
    pub fn new(
        scope: Option<(String, String)>,
        workspace: String,
        session: String,
        pane: String,
        cache: Cache,
    ) -> Self {
        let key = scope.map(|(server, generation)| (server, generation, workspace, session, pane));
        let restore = key
            .as_ref()
            .and_then(|key| cache.borrow().get(key).cloned());
        Self {
            key,
            cache,
            operation: 0,
            pending: None,
            waited: false,
            older: None,
            before: 0,
            restore,
        }
    }
    pub fn save(&self, presentation: &NativePresentation) {
        let Some(key) = &self.key else {
            return;
        };
        if self.restore.is_some() || presentation.history_pane() != Some(key.4.as_str()) {
            return;
        }
        let mut cache = self.cache.borrow_mut();
        let older = (self.older.as_deref()).filter(|_| !presentation.history_left());
        if let Some(token) = presentation.history_token().or(older) {
            if cache.len() >= 64 && !cache.contains_key(key) {
                cache.pop_first();
            }
            cache.insert(key.clone(), token.into());
        } else {
            cache.remove(key);
        }
    }
    /// Called before replacing the selected pane's viewport.
    pub fn before_pane(&mut self, pane: &str, presentation: &NativePresentation) {
        if self.key.as_ref().is_none_or(|key| key.4 == pane) {
            return;
        }
        self.save(presentation);
        if let Some(key) = self.key.as_mut() {
            key.4 = pane.into();
            self.restore = self.cache.borrow().get(key).cloned();
        }
        self.pending = None;
        self.older = None;
        self.before = self.operation;
    }
    /// Follows the read: its last known place, until the reader leaves it.
    fn follow(&mut self, presentation: &NativePresentation) {
        if let Some(token) = presentation.history_token() {
            if self.older.as_deref() != Some(token) {
                self.older = Some(token.into());
            }
        } else if presentation.history_left() {
            self.older = None;
            self.before = self.operation;
        }
    }
    pub fn after_pane(&mut self, presentation: &mut NativePresentation, now: u64) -> bool {
        if let Some(token) = self.restore.take() {
            presentation.restore_history(token, now);
            true
        } else {
            false
        }
    }
    /// Navigation drains the latest capture for at most three seconds, without
    /// replay, and does not wait for one that had to wait itself: the place
    /// before it is kept instead. Whether it must stay back this turn: giving
    /// a capture up takes the input targets away until the next frame, and a
    /// switch without them is refused.
    pub fn drain(
        &mut self,
        presentation: &mut NativePresentation,
        now: u64,
        navigating: bool,
    ) -> bool {
        let Some((_, ticket, deadline)) = &self.pending else {
            return false;
        };
        if now >= *deadline || (navigating && self.waited) {
            presentation.fail_history(ticket, now);
            self.pending = None;
            self.save(presentation);
        }
        true
    }
    pub fn request(
        &mut self,
        presentation: &mut NativePresentation,
        id: &str,
        request: u64,
        session: &str,
        now: u64,
    ) -> Result<Option<Command>, Error> {
        self.follow(presentation);
        let Some(action) = presentation.take_history_action() else {
            return Ok(None);
        };
        if self.key.is_none() {
            presentation.fail_history(&action.ticket, now);
            return Ok(None);
        }
        self.operation = self
            .operation
            .checked_add(1)
            .filter(|n| *n <= 9_007_199_254_740_991)
            .ok_or(Error::Invalid("native history operation exhausted"))?;
        let body = action
            .request_body(session)
            .map_err(|_| Error::Invalid("native history request identity"))?;
        let body = String::from_utf8(body)
            .map_err(|_| Error::Invalid("native history request encoding"))?;
        self.waited = self.pending.is_some();
        self.pending = Some((self.operation, action.ticket, now.saturating_add(3000)));
        Ok(Some(Command::NativeHistory {
            version: 1,
            id: id.into(),
            request,
            operation_id: self.operation,
            body,
        }))
    }
    pub fn response(
        &mut self,
        presentation: &mut NativePresentation,
        response: Response,
        now: u64,
    ) -> Result<bool, Error> {
        if self
            .pending
            .as_ref()
            .is_none_or(|(operation, _, _)| *operation != response.operation_id)
        {
            // A newer capture took its place, but its row is still near.
            if response.operation_id > self.before
                && let Some(Some(AnchorResult::Captured { token })) = response.native_result
            {
                self.older = Some(token);
            }
            return Ok(false);
        }
        let Some((_, ticket, _)) = self.pending.take() else {
            return Ok(false);
        };
        if matches!(response.status, Status::Failed) {
            presentation.fail_history(&ticket, now);
            return Ok(true);
        }
        let result = if let Some(result) = response.native_result {
            result
        } else {
            match (response.status, response.body, self.key.as_ref()) {
                (Status::Ok, Some(body), Some(key)) => Some(
                    decode_result(body.as_bytes(), &key.0, &key.1)
                        .map_err(|_| Error::Invalid("native history scope rejected"))?,
                ),
                _ => None,
            }
        };
        let changed = presentation.complete_history(&ticket, result, now);
        self.follow(presentation);
        self.save(presentation);
        Ok(changed)
    }
}

#[cfg(test)]
#[path = "browser_native_history_tests.rs"]
mod tests;
