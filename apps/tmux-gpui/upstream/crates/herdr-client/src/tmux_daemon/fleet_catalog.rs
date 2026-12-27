//! One bounded, read-only catalog result per machine. The owning worker retains
//! transport authority; this result contains only display data and server scopes.
use super::{
    CatalogIdentity, Error, ServerRegistration, Session, catalog::CatalogSnapshot, owner::Owner,
};
use crate::tmux_handoff::ServerScope;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FleetCatalog {
    pub identity: CatalogIdentity,
    /// The service's own version, for display only (#831).
    pub service_version: Option<String>,
    pub servers: Vec<ServerRegistration>,
    pub sessions: Vec<FleetCatalogSessions>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FleetCatalogSessions {
    pub scope: ServerScope,
    pub sessions: Vec<Session>,
}
impl Owner {
    /// The servers and their sessions. The remembered server list may start
    /// the traversal; the read that ends it always asks. When the two differ,
    /// a server came or went since the list was remembered: that is no fault
    /// of this read, so everything is read again from a fresh list, once.
    pub(super) fn fleet_catalog(&self, cancelled: &Arc<AtomicBool>) -> Result<FleetCatalog, Error> {
        if cancelled.load(Ordering::Acquire) {
            return Err(Error::Retired);
        }
        let (start, remembered) = self.known_catalog()?;
        match self.traverse(start, cancelled) {
            Err(Error::ServerChanged) if remembered => self.traverse(self.catalog()?, cancelled),
            result => result,
        }
    }
    fn traverse(
        &self,
        catalog: CatalogSnapshot,
        cancelled: &Arc<AtomicBool>,
    ) -> Result<FleetCatalog, Error> {
        let current = || {
            if cancelled.load(Ordering::Acquire) {
                Err(Error::Retired)
            } else {
                Ok(())
            }
        };
        current()?;
        let mut sessions = Vec::new();
        let mut count = 0;
        // Match the native Home publication limit, including offline entries.
        for entry in catalog.servers.iter().take(32) {
            current()?;
            let ServerRegistration::Online { scope, .. } = entry else {
                continue;
            };
            let mut client = self.select_server(scope)?;
            client.bind_request(Arc::clone(cancelled));
            let result = client.sessions();
            client.retire();
            let values = result?;
            count += values.len();
            if count > 4096 {
                return Err(Error::ResourceFormat);
            }
            sessions.push(FleetCatalogSessions {
                scope: scope.clone(),
                sessions: values,
            });
        }
        current()?;
        // No partially gathered data is published if an owner or registration
        // changed during traversal. Session lists are observations, not a lock or
        // a reusable selection grant; opening still verifies the selected scope.
        let end = self.catalog()?;
        current()?;
        if end.identity != catalog.identity {
            return Err(Error::IdentityChanged);
        }
        if end.servers != catalog.servers {
            return Err(Error::ServerChanged);
        }
        Ok(FleetCatalog {
            identity: catalog.identity,
            service_version: catalog.service_version,
            servers: catalog.servers,
            sessions,
        })
    }
}
