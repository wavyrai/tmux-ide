//! The way to another machine. This module alone knows what kind of way that
//! is; SSH is the only one. Everything else asks a source two questions, "is
//! it remote?" and "may I change it?" ([`super::CatalogSource`]), and never
//! reads the SSH destination: over another way there is none, and a feature
//! that took that for "this Mac" would act on the wrong machine. The app's
//! `route_rule` test finds code that does.
use crate::tmux_ssh::{self, DiscoveryError, RemoteTransport, SshTarget, TransportError};
use std::{sync::atomic::AtomicBool, time::Instant};

/// The way to one machine, as it was written.
#[derive(Clone, Debug)]
pub struct Route(Kind);
#[derive(Clone, Debug)]
enum Kind {
    Ssh(SshTarget),
    #[cfg(any(test, feature = "test-route"))]
    Test(stand_in::StandIn),
}
impl From<SshTarget> for Route {
    fn from(target: SshTarget) -> Self {
        Self(Kind::Ssh(target))
    }
}
impl Route {
    /// The way a saved machine's address, or the one the app was started with,
    /// describes. Anything but an SSH destination is an error: an address of a
    /// kind this app doesn't know must not be tried as another kind.
    pub fn parse(address: &str) -> Result<Self, tmux_ssh::Error> {
        SshTarget::parse(address).map(Self::from)
    }
    /// The address, for a person to read.
    pub fn address(&self) -> &str {
        match &self.0 {
            Kind::Ssh(target) => target.as_str(),
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(route) => route.name(),
        }
    }
    /// What the machine grants before its daemon was asked. Whoever may sign in
    /// over SSH may do there what the account may; any other way must ask.
    pub(super) fn unasked_grant(&self) -> super::Grant {
        match &self.0 {
            Kind::Ssh(_) => super::Grant::Full,
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(_) => super::Grant::Unknown,
        }
    }
    /// What this process files the route, its proof and its refusals under.
    /// Two kinds never share one: a `:` outside brackets is no SSH destination.
    pub(super) fn name(&self) -> &str {
        self.address()
    }
    /// The machine as it was written, with the kind: the same text for the same
    /// address, and never one of another kind. Holds no credentials.
    pub(super) fn key(&self) -> String {
        match &self.0 {
            Kind::Ssh(target) => format!("ssh:{}", target.as_str()),
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(route) => route.name().to_owned(),
        }
    }
    /// The machine the address leads to now, when the way can say so.
    pub(super) fn machine(&self, cancelled: &AtomicBool) -> Option<String> {
        match &self.0 {
            Kind::Ssh(target) => tmux_ssh::machine(target, cancelled),
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(_) => None,
        }
    }
    /// Where the address leads is asked anew next time.
    pub(super) fn ask_again(&self) {
        match &self.0 {
            Kind::Ssh(target) => tmux_ssh::ask_again(Some(target)),
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(_) => {}
        }
    }
    /// Opens the way, unless the machine refused before and nobody asked since.
    pub(super) fn open(
        &self,
        expected_environment: Option<&str>,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> Result<RemoteTransport, TransportError> {
        match &self.0 {
            Kind::Ssh(target) => super::parked::PARKED.check(target.as_str()).and_then(|()| {
                let result =
                    RemoteTransport::connect(target, expected_environment, cancelled, deadline);
                super::parked::PARKED.note(target.as_str(), &result);
                result
            }),
            #[cfg(any(test, feature = "test-route"))]
            Kind::Test(route) => route.open(expected_environment),
        }
    }
    /// The address led somewhere else each time it was asked: not again until a
    /// person asks.
    pub(super) fn unsettled(&self) -> TransportError {
        let unsettled = Err(DiscoveryError::Unsettled.into());
        super::parked::PARKED.note::<()>(self.name(), &unsettled);
        DiscoveryError::Unsettled.into()
    }
    /// The SSH destination, for the SSH tests. Not in the app: ask
    /// `CatalogSource::is_remote` there.
    #[cfg(any(test, feature = "test-route"))]
    pub(super) fn ssh_target(&self) -> Option<&str> {
        match &self.0 {
            Kind::Ssh(target) => Some(target.as_str()),
            Kind::Test(_) => None,
        }
    }
}

/// A second kind of way, in tests only: it reaches a listener of the test, and
/// proves the daemon there as any way does. No app build has it.
#[cfg(any(test, feature = "test-route"))]
mod stand_in {
    use super::{RemoteTransport, Route, TransportError};
    use crate::tmux_ssh::{DiscoveryError, RemoteDescriptor};

    #[derive(Clone, Debug)]
    pub(super) struct StandIn {
        name: String,
        port: u16,
        descriptor: String,
    }
    impl StandIn {
        pub(super) fn name(&self) -> &str {
            &self.name
        }
        pub(super) fn open(
            &self,
            expected_environment: Option<&str>,
        ) -> Result<RemoteTransport, TransportError> {
            let descriptor =
                RemoteDescriptor::parse(self.descriptor.as_bytes(), expected_environment)
                    .map_err(DiscoveryError::from)?;
            RemoteTransport::fixture(self.port, descriptor)
        }
    }
    impl Route {
        /// `descriptor` is what the machine's `remote-daemon-info` prints.
        #[doc(hidden)]
        pub fn stand_in(name: &str, port: u16, descriptor: &str) -> Self {
            Self(super::Kind::Test(StandIn {
                name: format!("test:{name}"),
                port,
                descriptor: descriptor.to_owned(),
            }))
        }
    }
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
