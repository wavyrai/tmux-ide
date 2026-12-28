//! Pushed fleet frames (card #979). A daemon pushes them only on a socket it
//! granted in the upgrade response (`x-tmux-ide-push: catalog,agents`), and
//! this client parses them only then: an older daemon sends no header and the
//! lane stays on invalidations and reads.
use super::{
    AgentObservation, Error, FleetCatalogSessions, ServerRegistration, Session,
    later_rows::readable,
};
use crate::tmux_handoff::ServerScope;
use serde::Deserialize;

pub(crate) const HEADER: &str = "x-tmux-ide-push";

/// What a socket asked for and the daemon granted. Only both count.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PushGrant {
    pub catalog: bool,
    pub agents: bool,
    pub machines: bool,
}
impl PushGrant {
    /// The catalog lane's request.
    pub(crate) const CATALOG_LANE: Self = Self {
        catalog: true,
        agents: true,
        machines: false,
    };
    /// The machine watch's request.
    pub(crate) const MACHINES: Self = Self {
        catalog: false,
        agents: false,
        machines: true,
    };
    /// The query value that asks for this grant: `catalog,agents`.
    pub(crate) fn query(self) -> String {
        self.names().collect::<Vec<_>>().join(",")
    }
    fn names(self) -> impl Iterator<Item = &'static str> {
        [
            (self.catalog, "catalog"),
            (self.agents, "agents"),
            (self.machines, "machines"),
        ]
        .into_iter()
        .filter_map(|(on, name)| on.then_some(name))
    }
    /// The daemon's grant in the 101 response, limited to what `self` asked
    /// for. An absent or malformed header grants nothing.
    pub(crate) fn granted<T>(self, response: &tungstenite::http::Response<T>) -> Self {
        let Some(value) = response.headers().get(HEADER) else {
            return Self::default();
        };
        let Ok(value) = value.to_str() else {
            return Self::default();
        };
        let advertised = Self::parse(value);
        Self {
            catalog: self.catalog && advertised.catalog,
            agents: self.agents && advertised.agents,
            machines: self.machines && advertised.machines,
        }
    }
    /// A comma-separated list of names. Names this client does not know are
    /// skipped; an overlong value grants nothing.
    pub fn parse(value: &str) -> Self {
        let mut grant = Self::default();
        if value.len() > 256 {
            return grant;
        }
        for name in value.split(',').map(str::trim) {
            match name {
                "catalog" => grant.catalog = true,
                "agents" => grant.agents = true,
                "machines" => grant.machines = true,
                _ => {}
            }
        }
        grant
    }
}

/// One server's pushed session rows, each with its `faviconDigest`.
pub type PushedRows = Vec<(Session, Option<String>)>;
/// A `fleet.catalog` frame's projection before its favicons are resolved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushedFleet {
    pub servers: Vec<ServerRegistration>,
    /// Each server's sessions with each row's `faviconDigest`.
    pub sessions: Vec<(ServerScope, PushedRows)>,
}
/// One `agents.changed` frame: `observation: None` asks for a read of that
/// one session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PushedAgents {
    pub read_start: u64,
    pub scope: ServerScope,
    pub live_session_id: String,
    pub workspace_name: String,
    pub observation: Option<AgentObservation>,
}

#[derive(Deserialize)]
pub(super) struct WireFleet {
    servers: Vec<serde_json::Value>,
    sessions: Vec<WireGroup>,
}
#[derive(Deserialize)]
struct WireGroup {
    server: ServerScope,
    sessions: Vec<serde_json::Value>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSession {
    live_session_id: String,
    session_name: String,
    #[serde(deserialize_with = "required_option")]
    workspace_name: Option<String>,
    pane_count: u32,
    window_count: u32,
    largest_window_pane_count: u32,
    #[serde(deserialize_with = "required_option")]
    last_activity: Option<i64>,
    #[serde(deserialize_with = "required_option")]
    favicon_digest: Option<String>,
}
fn required_option<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(d)
}
/// 16 lowercase hex digits: the first 64 bits of a sha256.
fn favicon_digest(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
/// The daemon's digest of a favicon: the first 16 hex digits of the sha256
/// of `mime`, a NUL and `data`.
pub(super) fn digest_of(favicon: &super::Favicon) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(favicon.mime.as_bytes());
    hash.update([0]);
    hash.update(favicon.data.as_bytes());
    hash.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
impl WireSession {
    fn row(self) -> (Session, Option<String>) {
        let session = Session {
            live_session_id: self.live_session_id,
            session_name: self.session_name,
            workspace_name: self.workspace_name,
            pane_count: self.pane_count,
            window_count: Some(self.window_count),
            last_activity: self.last_activity,
            favicon: None,
            largest_window_pane_count: Some(self.largest_window_pane_count),
        };
        (session, self.favicon_digest)
    }
    fn valid(&self) -> bool {
        self.favicon_digest.as_deref().is_none_or(favicon_digest)
            && super::sessions::valid_row(&self.clone().row().0, true, true)
    }
}
impl WireFleet {
    /// The same rules as a read: at most 32 servers, each listed once, and
    /// version 3 session rows (at most 4096 in all) only for online servers.
    /// `None`: this app can read none of the servers, or none of one server's
    /// sessions, so the lane reads them and says so (#1190).
    pub(super) fn validated(self) -> Result<Option<PushedFleet>, Error> {
        if self.servers.len() > 32
            || self.sessions.len() > 32
            || self
                .sessions
                .iter()
                .map(|g| g.sessions.len())
                .sum::<usize>()
                > 4096
        {
            return Err(Error::ResourceFormat);
        }
        let listed = self.servers.len();
        let Some(servers) = super::servers::parse_list(self.servers)? else {
            return Ok(None);
        };
        let mut groups: Vec<(ServerScope, PushedRows)> = Vec::with_capacity(self.sessions.len());
        for group in self.sessions {
            if groups.iter().any(|(scope, _)| scope == &group.server) {
                return Err(Error::ResourceFormat);
            }
            let online = servers.iter().any(|server| {
                matches!(server, ServerRegistration::Online { scope, .. } if scope == &group.server)
            });
            if !online {
                // The sessions of a server whose own row was left out.
                if servers.len() < listed {
                    continue;
                }
                return Err(Error::ResourceFormat);
            }
            let Some(rows) = readable("sessions", group.sessions, WireSession::valid) else {
                return Ok(None);
            };
            let rows = rows.into_iter().map(WireSession::row).collect();
            groups.push((group.server, rows));
        }
        Ok(Some(PushedFleet {
            servers,
            sessions: groups,
        }))
    }
}

/// Favicons by digest, filled from one server's `sessions` read when a
/// pushed row names a digest this lane has not seen. Bounded: a full cache
/// starts over.
#[derive(Default)]
pub(super) struct Favicons(std::collections::HashMap<String, Option<super::Favicon>>);
const MAX_FAVICONS: usize = 1024;
impl Favicons {
    /// The pushed catalog with every favicon in place. `read` fetches one
    /// server's session rows; it runs only for a server with a new digest.
    pub(super) fn resolve(
        &mut self,
        fleet: PushedFleet,
        mut read: impl FnMut(&ServerScope) -> Result<Vec<Session>, Error>,
    ) -> Result<(Vec<ServerRegistration>, Vec<FleetCatalogSessions>), Error> {
        let mut groups = Vec::with_capacity(fleet.sessions.len());
        for (scope, rows) in fleet.sessions {
            let unknown = rows.iter().any(|(_, digest)| {
                digest
                    .as_ref()
                    .is_some_and(|digest| !self.0.contains_key(digest))
            });
            if unknown {
                let read = read(&scope)?;
                if self.0.len() + rows.len() > MAX_FAVICONS {
                    self.0.clear();
                }
                // Each favicon read is kept under its own digest, so one that
                // changed after the push never stands in for the pushed one.
                for favicon in read.into_iter().filter_map(|r| r.favicon) {
                    self.0.insert(digest_of(&favicon), Some(favicon));
                }
                // A digest the read did not have is remembered as none: the
                // next push does not read again for it.
                for digest in rows.iter().filter_map(|(_, digest)| digest.as_ref()) {
                    self.0.entry(digest.clone()).or_insert(None);
                }
            }
            let sessions = rows
                .into_iter()
                .map(|(mut session, digest)| {
                    session.favicon =
                        digest.and_then(|digest| self.0.get(&digest).cloned().flatten());
                    session
                })
                .collect();
            groups.push(FleetCatalogSessions { scope, sessions });
        }
        Ok((fleet.servers, groups))
    }
}

#[cfg(test)]
#[path = "push_wire_tests.rs"]
mod tests;
/// The shared contract fixtures (packages/contracts), for tests here.
#[cfg(test)]
pub(crate) mod fixtures {
    pub const FLEET_CATALOG: &str = include_str!(
        "../../../../../../../packages/contracts/fixtures/daemon-events-push/fleet-catalog.json"
    );
    pub const FLEET_CATALOG_NULL: &str = include_str!(
        "../../../../../../../packages/contracts/fixtures/daemon-events-push/fleet-catalog-null.json"
    );
    pub const AGENTS_CHANGED: &str = include_str!(
        "../../../../../../../packages/contracts/fixtures/daemon-events-push/agents-changed.json"
    );
    pub const AGENTS_CHANGED_NULL: &str = include_str!(
        "../../../../../../../packages/contracts/fixtures/daemon-events-push/agents-changed-null.json"
    );
    pub const MACHINES_REGISTRY: &str = include_str!(
        "../../../../../../../packages/contracts/fixtures/daemon-events-push/machines-registry.json"
    );
    /// `name` with `edit` applied to its JSON.
    pub fn frame(text: &str, edit: impl FnOnce(&mut serde_json::Value)) -> String {
        let mut value: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
        edit(&mut value);
        value.to_string()
    }
}
