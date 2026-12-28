//! The first session on another machine, when no tmux server runs there.
//!
//! Local authority plays no part: [`super::LocalSessionProof`] stays with this
//! Mac, and [`Owner::local`] still refuses a remote owner. What is used is the
//! route every further session on that machine is created over: a connection
//! that proved its daemon, with that daemon's own token. A machine that refuses
//! the token refuses the list, which is read before anything is sent.
use super::{CatalogIdentity, CreatedSession, Error, FleetCatalog, ServerRegistration};
use super::{local_session, owner::Owner};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use uuid::Uuid;

/// One click. The daemon remembers finished creations by `operation_id`, so
/// the same request sent again answers with the session it already made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteSessionRequest {
    /// The daemon whose list showed no running server. Another one, also the
    /// same daemon after a restart, gets nothing.
    pub daemon: CatalogIdentity,
    pub operation_id: Uuid,
    pub display_name: String,
    /// A person asked for the same click again, after its answer was lost. Its
    /// session may run by now, so a running server is no reason to stop.
    pub again: bool,
}
fn current(cancelled: &AtomicBool) -> Result<(), Error> {
    if cancelled.load(Ordering::Acquire) {
        Err(Error::Retired)
    } else {
        Ok(())
    }
}
impl Owner {
    fn verify_remote(&self, daemon: &CatalogIdentity) -> Result<(), Error> {
        if matches!(self, Self::Local(_)) {
            return Err(Error::RemoteRouteRequired);
        }
        if &self.catalog_identity() != daemon {
            return Err(Error::IdentityChanged);
        }
        Ok(())
    }
    /// Sends one request at most. [`Error::ActionUncertain`] means that it was
    /// sent and the answer is not known; any other error, that no session was
    /// made for it.
    pub(super) fn create_remote_session(
        &self,
        request: &RemoteSessionRequest,
        cancelled: &AtomicBool,
    ) -> Result<CreatedSession, Error> {
        let name = request.display_name.trim();
        if !super::create_session::valid_display(name) {
            return Err(Error::ActionInput);
        }
        current(cancelled)?;
        self.verify_remote(&request.daemon)?;
        let online = (self.list_servers()?.iter())
            .any(|server| matches!(server, ServerRegistration::Online { .. }));
        if online && !request.again {
            return Err(Error::ServerChanged);
        }
        current(cancelled)?;
        let generation = &request.daemon.instance_id;
        let body = serde_json::json!({
            "displayName": name,
            "includeLiveSessionId": true,
            "expectedDaemonInstanceId": generation,
        })
        .to_string();
        let operation = request.operation_id.to_string();
        let principal = format!("gpui-native-remote-create:{operation}");
        let answer = self.post_resource_with_options(
            "api/v2/action/workspace.session.create",
            body.as_bytes(),
            &[
                ("X-Tmux-Ide-Operation-Id", &operation),
                ("X-Tmux-Ide-Host-Client-Id", &principal),
            ],
            Duration::from_secs(10),
        );
        let uncertain = |source| Error::ActionUncertain {
            operation_id: request.operation_id,
            source: Box::new(source),
        };
        match answer {
            Ok(bytes) => match refusal(&bytes) {
                Some(refused) => Err(refused),
                None => local_session::parse(&bytes, request.operation_id, generation)
                    .map_err(uncertain),
            },
            // The action's own errors come with a 200: these say that there is
            // no such action, or none that takes this request.
            Err(Error::RequestStatus(400 | 404 | 405)) => Err(Error::ActionUnknown),
            Err(Error::RequestStatus(status @ 400..=499)) => Err(Error::RequestStatus(status)),
            Err(error) => Err(uncertain(error)),
        }
    }
    /// The list after a create, once it has the created session.
    pub(super) fn remote_session_catalog(
        &self,
        daemon: &CatalogIdentity,
        live_session_id: Option<&str>,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<FleetCatalog, Error> {
        self.catalog_listing(live_session_id, cancelled, || self.verify_remote(daemon))
    }
}
/// The daemon's own "no". An `internal` error is none: it can come after the
/// session was made, so the outcome is not known.
fn refusal(bytes: &[u8]) -> Option<Error> {
    #[derive(serde::Deserialize)]
    struct Refused {
        ok: bool,
        error: Reason,
    }
    #[derive(serde::Deserialize)]
    struct Reason {
        code: String,
        #[serde(default)]
        message: String,
    }
    let refused: Refused = serde_json::from_slice(bytes).ok()?;
    match refused.error.code.as_str() {
        _ if refused.ok => None,
        "internal" => None,
        // The name was checked here, so it is the request it does not know.
        "validation_failed" => Some(Error::ActionUnknown),
        _ => Some(Error::ActionRefused(
            (refused.error.message.chars())
                .filter(|c| !c.is_control())
                .take(200)
                .collect(),
        )),
    }
}
#[cfg(all(test, unix))]
#[path = "remote_session_tests.rs"]
mod tests;
