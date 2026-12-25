//! tmux-ide SSH transport foundations. Decoded descriptors are not provenance:
//! only an owned authenticated SSH exchange may establish a remote connection.
mod command;
#[cfg(all(test, unix))]
pub(crate) use command::fake;
mod descriptor;
pub use command::{SshTarget, discovery_command, tunnel_command};
pub use descriptor::{PeerIdentity, RemoteDescriptor, RemoteFailure};
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum Error {
    #[error("Invalid SSH destination")]
    Target,
    #[error("Invalid remote daemon descriptor")]
    Descriptor,
    #[error("Remote daemon protocol {0} is incompatible")]
    Incompatible(u32),
    #[error("Remote daemon discovery failed ({0:?})")]
    Remote(RemoteFailure),
    #[error("Remote environment identity does not match the saved machine")]
    Environment,
    #[error("Invalid SSH forward port")]
    Port,
}

#[cfg(unix)]
mod discovery;
mod said;
#[cfg(unix)]
pub use discovery::{DiscoveryError, discover};
pub use said::Said;

mod connection;
pub use connection::{ConnectionError, VerifiedConnection};

#[cfg(unix)]
mod machine;
#[cfg(unix)]
mod messages;
#[cfg(unix)]
mod notice;
#[cfg(unix)]
mod redact;
#[cfg(unix)]
mod startup;
#[cfg(all(test, unix))]
pub(crate) use machine::TIMEOUTS;
#[cfg(unix)]
pub(crate) use machine::{ask_again, machine};
#[cfg(unix)]
pub use notice::Notice;

#[cfg(unix)]
mod tunnel;
#[cfg(unix)]
pub use tunnel::{Tunnel, TunnelError};

#[cfg(unix)]
mod transport;
#[cfg(test)]
pub(crate) use transport::PROOF_LIMIT;
#[cfg(unix)]
pub(crate) use transport::Probe;
#[cfg(unix)]
pub use transport::{RemoteTransport, TransportError};

#[cfg(test)]
pub(crate) mod fake_daemon;
mod socket_identity;
pub use socket_identity::{IdentityError, verify_socket_identity};
