use super::{Error, LocalDaemon, ServerRegistration};
use crate::tmux_handoff::ServerScope;
use serde::Deserialize;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

/// One selected server incarnation. Retirement never waits for network IO.
/// A delayed response cannot be accepted after this selection is retired.
pub struct ServerClient {
    pub(super) daemon: super::owner::Owner,
    scope: ServerScope,
    retired: AtomicBool,
    request_cancelled: Option<Arc<AtomicBool>>,
    /// attach-rtt: the next stream's socket, dialed when an open began.
    pub(super) prepared: std::sync::Mutex<Option<crate::tmux_stream::PreparedSocket>>,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub live_session_id: String,
    pub session_name: String,
    #[serde(deserialize_with = "nullable_workspace")]
    pub workspace_name: Option<String>,
    pub pane_count: u32,
    /// Version 2 only (#705): the session's windows, its tmux activity time
    /// in epoch seconds, and its project's favicon. A version 1 daemon sends
    /// none of them.
    #[serde(default)]
    pub window_count: Option<u32>,
    #[serde(default)]
    pub last_activity: Option<i64>,
    #[serde(default)]
    pub favicon: Option<Favicon>,
    /// Version 3 only (#806): the pane count of the session's largest
    /// verified window. A stream carries one window, so this, not
    /// `pane_count`, says whether the session opens.
    #[serde(default)]
    pub largest_window_pane_count: Option<u32>,
}
/// A project's favicon as the daemon found it: the raw file, base64-encoded.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Favicon {
    pub mime: String,
    pub data: String,
}
fn nullable_workspace<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(deserializer)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resource {
    version: u8,
    server: ServerScope,
    sessions: Vec<Session>,
}

impl LocalDaemon {
    /// Bind only a currently advertised online registration. Never substitute a
    /// different server, including when the same registration has a new generation.
    pub fn select_server(self: &Arc<Self>, scope: &ServerScope) -> Result<ServerClient, Error> {
        super::owner::Owner::Local(Arc::clone(self)).select_server(scope)
    }
}
impl super::owner::Owner {
    pub(super) fn select_server(&self, scope: &ServerScope) -> Result<ServerClient, Error> {
        let listed = |servers: &[ServerRegistration]| {
            servers.iter().any(|entry| {
                matches!(entry, ServerRegistration::Online { scope: current, .. } if current == scope)
            })
        };
        let found = match self {
            // A remembered list may be older than the server: a miss in it
            // asks once before the server counts as changed.
            Self::Local(daemon) => match daemon.remembered_or_listed()? {
                (servers, true) if !listed(&servers) => listed(&daemon.list_servers()?),
                (servers, _) => listed(&servers),
            },
            #[cfg(unix)]
            Self::Remote(_) => listed(&self.known_servers()?),
        };
        if !found {
            return Err(Error::ServerChanged);
        }
        Ok(ServerClient {
            daemon: self.clone(),
            scope: scope.clone(),
            retired: AtomicBool::new(false),
            request_cancelled: None,
            prepared: std::sync::Mutex::new(None),
        })
    }
}
impl super::owner::Owner {
    /// One server's sessions for a pushed catalog's new favicon digest (card
    /// #979). The pushed catalog, from this owner's authenticated events
    /// socket, is what lists `scope` as online: no server list is read first.
    pub(super) fn pushed_sessions(
        &self,
        scope: &ServerScope,
        cancelled: Arc<AtomicBool>,
    ) -> Result<Vec<Session>, Error> {
        let mut client = ServerClient {
            daemon: self.clone(),
            scope: scope.clone(),
            retired: AtomicBool::new(false),
            request_cancelled: None,
            prepared: std::sync::Mutex::new(None),
        };
        client.bind_request(cancelled);
        let result = client.sessions();
        client.retire();
        result
    }
}
impl ServerClient {
    pub fn scope(&self) -> &ServerScope {
        &self.scope
    }
    pub fn retire(&self) {
        self.retired.store(true, Ordering::Release);
    }
    pub(super) fn bind_request(&mut self, cancelled: Arc<AtomicBool>) {
        self.request_cancelled = Some(cancelled);
    }
    pub(super) fn assert_current(&self) -> Result<(), Error> {
        if self.retired.load(Ordering::Acquire)
            || self
                .request_cancelled
                .as_ref()
                .is_some_and(|cancelled| cancelled.load(Ordering::Acquire))
        {
            Err(Error::Retired)
        } else {
            Ok(())
        }
    }
    /// The daemon's product version, local or over SSH. A remote one is the
    /// version in its SSH descriptor, which each socket of the route proves:
    /// the daemon's `/identity` on that socket must name the same version,
    /// instance and start, or the socket is refused before any request. A
    /// daemon updated underneath fails that proof, and the route that
    /// replaces it carries the new version.
    pub(super) fn product_version(&self) -> Option<String> {
        match &self.daemon {
            super::owner::Owner::Local(local) => Some(local.product_version().to_owned()),
            #[cfg(unix)]
            super::owner::Owner::Remote(remote) => Some(remote.product_version().to_owned()),
        }
    }
    /// Whether this daemon streams one window (#806).
    pub(super) fn window_streams(&self) -> bool {
        super::capability::knows_window_streams(self.product_version().as_deref())
    }
    pub fn sessions(&self) -> Result<Vec<Session>, Error> {
        self.assert_current()?;
        // The daemon answers only the exact version it is asked for, else
        // version 1: ask for 3 only where it exists.
        let version = if self.window_streams() { 3 } else { 2 };
        let path = format!(
            "api/v1/tmux-servers/{}/{}/sessions?version={version}",
            self.scope.server_id, self.scope.generation
        );
        let result = self.daemon.get_resource(&path);
        // Retirement takes precedence over a result or error from the old route.
        self.assert_current()?;
        let parsed = parse(&result?, &self.scope);
        self.assert_current()?;
        parsed
    }
}
fn parse(bytes: &[u8], scope: &ServerScope) -> Result<Vec<Session>, Error> {
    let resource: Resource = serde_json::from_slice(bytes).map_err(|_| Error::ResourceFormat)?;
    // An older daemon ignores `?version=2` and answers version 1, which has
    // none of the version 2 fields.
    let (v2, v3) = match resource.version {
        1 => (false, false),
        2 => (true, false),
        3 => (true, true),
        _ => return Err(Error::ResourceFormat),
    };
    if resource.sessions.len() > 4096 {
        return Err(Error::ResourceFormat);
    }
    if &resource.server != scope {
        return Err(Error::ServerChanged);
    }
    validate_rows(&resource.sessions, v2, v3)?;
    Ok(resource.sessions)
}
/// The row rules of a `sessions` read at `v2`/`v3`; a pushed catalog's rows
/// (card #979) are version 3.
pub(super) fn validate_rows(sessions: &[Session], v2: bool, v3: bool) -> Result<(), Error> {
    if sessions.len() > 4096 {
        return Err(Error::ResourceFormat);
    }
    for entry in sessions {
        let Some(suffix) = entry.live_session_id.strip_prefix("live-session.") else {
            return Err(Error::ResourceFormat);
        };
        if suffix.len() != 20
            || !suffix
                .bytes()
                .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
            || !valid_name(&entry.session_name)
            || entry
                .workspace_name
                .as_ref()
                .is_some_and(|v| !valid_name(v))
            || (v2 && entry.window_count.is_none())
            || (!v2
                && (entry.window_count.is_some()
                    || entry.last_activity.is_some()
                    || entry.favicon.is_some()))
            || entry.window_count == Some(0)
            || v3 != entry.largest_window_pane_count.is_some()
            || entry
                .largest_window_pane_count
                .is_some_and(|largest| largest > entry.pane_count)
        {
            return Err(Error::ResourceFormat);
        }
    }
    Ok(())
}
fn valid_name(value: &str) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= 160
}

#[cfg(test)]
#[path = "sessions_tests.rs"]
mod tests;
