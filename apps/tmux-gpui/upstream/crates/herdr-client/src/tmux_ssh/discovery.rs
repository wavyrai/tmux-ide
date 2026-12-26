//! Blocking worker-only discovery. Both pipes are nonblocking and drained with a
//! per-turn budget; inherited pipe writers cannot outlive the operation deadline.
use super::{RemoteDescriptor, Said, SshTarget, discovery_command};
use std::{
    io::{self, Read},
    os::fd::AsFd,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, thiserror::Error)]
pub enum DiscoveryError {
    #[error("SSH discovery was cancelled")]
    Cancelled,
    #[error("SSH discovery timed out")]
    Timeout,
    #[error("SSH discovery output exceeds its limit")]
    OutputLimit,
    #[error("Remote tmux-ide CLI is missing")]
    MissingCli,
    #[error("SSH host key verification failed")]
    HostKey(Said),
    #[error("SSH authentication failed")]
    Authentication(Said),
    #[error("SSH discovery failed")]
    Exit(Said),
    /// ssh said the machine can't be reached: no route, refused, an
    /// unreachable network, an unresolved name or a timed-out connect. The
    /// machine is likely off or away; retried like a timeout (r4).
    #[error("SSH could not reach the machine")]
    Unreachable(Said),
    /// Another daemon answers for this machine than the one before; its
    /// `environmentId`, when it proves one.
    #[error("A different machine answered")]
    OtherMachine(Option<String>),
    /// ssh's config leads somewhere else each time it is asked.
    #[error("ssh gives different answers for this name")]
    Unsettled,
    #[error("SSH discovery I/O failed")]
    Io(#[from] io::Error),
    #[error(transparent)]
    Descriptor(#[from] super::Error),
}

impl DiscoveryError {
    /// ssh's own one-line reason for the failure, when it gave one in its
    /// own words (`Said`); never anything else the process wrote.
    pub fn said(&self) -> Option<&str> {
        match self {
            Self::HostKey(said)
            | Self::Authentication(said)
            | Self::Exit(said)
            | Self::Unreachable(said) => said.line(),
            _ => None,
        }
    }
}

struct OwnedChild(Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Run on a background worker, never the UI thread. A descriptor is still not
/// proof that a later forwarded TCP connection belongs to this daemon.
pub fn discover(
    target: &SshTarget,
    expected_environment: Option<&str>,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<RemoteDescriptor, DiscoveryError> {
    discover_observed(
        target,
        expected_environment,
        cancelled,
        deadline,
        &mut Diagnostics::default(),
    )
}
/// [`discover`], keeping what ssh wrote to stderr.
pub(super) fn discover_observed(
    target: &SshTarget,
    expected_environment: Option<&str>,
    cancelled: &AtomicBool,
    deadline: Instant,
    diagnostics: &mut Diagnostics,
) -> Result<RemoteDescriptor, DiscoveryError> {
    let bytes = execute(discovery_command(target), cancelled, deadline, diagnostics)?;
    Ok(RemoteDescriptor::parse(&bytes, expected_environment)?)
}

pub(super) fn nonblocking(fd: &impl AsFd) -> io::Result<()> {
    let flags = rustix::fs::fcntl_getfl(fd)?;
    Ok(rustix::fs::fcntl_setfl(
        fd,
        flags | rustix::fs::OFlags::NONBLOCK,
    )?)
}

fn check(cancelled: &AtomicBool, deadline: Instant) -> Result<(), DiscoveryError> {
    if cancelled.load(Ordering::Acquire) {
        return Err(DiscoveryError::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(DiscoveryError::Timeout);
    }
    Ok(())
}

pub(super) fn execute(
    mut command: Command,
    cancelled: &AtomicBool,
    deadline: Instant,
    diagnostics: &mut Diagnostics,
) -> Result<Vec<u8>, DiscoveryError> {
    check(cancelled, deadline)?;
    let mut child = OwnedChild(
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?,
    );
    let mut stdout = child
        .0
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing stdout"))?;
    let mut stderr = child
        .0
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("missing stderr"))?;
    nonblocking(&stdout)?;
    nonblocking(&stderr)?;
    let mut bytes = Vec::new();
    let mut output_done = false;
    let mut error_done = false;
    let mut status = None;
    loop {
        check(cancelled, deadline)?;
        if !output_done {
            output_done = drain(&mut stdout, |chunk| {
                if bytes.len() + chunk.len() > 32 * 1024 {
                    return Err(DiscoveryError::OutputLimit);
                }
                bytes.extend_from_slice(chunk);
                Ok(())
            })?;
        }
        if !error_done {
            error_done = drain(&mut stderr, |chunk| {
                diagnostics.observe(chunk);
                Ok(())
            })?;
        }
        if status.is_none() {
            status = child.0.try_wait()?;
        }
        if let Some(status) = status {
            if !status.success() {
                // What it wrote between the read above and its exit.
                drain(&mut stderr, |chunk| {
                    diagnostics.observe(chunk);
                    Ok(())
                })?;
                return Err(if status.code() == Some(127) {
                    DiscoveryError::MissingCli
                } else {
                    diagnostics.failure()
                });
            }
            if output_done && error_done {
                return Ok(bytes);
            }
        }
        thread::sleep(
            Duration::from_millis(5).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

#[derive(Default)]
pub(super) struct Diagnostics {
    tail: Vec<u8>,
    host_key: bool,
    authentication: bool,
    unreachable: bool,
}
/// ssh's own words for a machine it could not reach, lowercased. Only these
/// are retried, and only on a line ssh itself wrote (see [`ssh_unreachable`]):
/// the tail also holds the remote command's stderr, whose own "connection
/// refused" must not turn a failure into a retry. Anything else stays a
/// failure.
const UNREACHABLE: [&str; 5] = [
    "no route to host",
    "connection refused",
    "network is unreachable",
    "could not resolve hostname",
    "operation timed out",
];
/// Linux's strerror(ETIMEDOUT). A jump host reports its own connect error,
/// and most jump hosts are Linux, where a timed-out connect reads this way
/// rather than macOS's "operation timed out".
const JUMP_TIMED_OUT: &str = "connection timed out";

/// Whether `line` (lowercased) is ssh saying the machine can't be reached.
/// Two forms, both written by ssh itself at the start of a line:
/// - `ssh: connect to host H port P: <error>` (sshconnect.c) and
///   `ssh: Could not resolve hostname H: <error>` (ssh.c);
/// - through a jump host, the jump host could not connect onward:
///   `channel N: open failed: connect failed: <error>` (channels.c,
///   channel_input_open_failure; <error> is the jump host's strerror, from
///   channel_post_connecting), followed by "stdio forwarding failed".
fn ssh_unreachable(line: &str) -> bool {
    if line.starts_with("ssh: ") {
        return UNREACHABLE.iter().any(|words| line.contains(words));
    }
    let Some(rest) = line.strip_prefix("channel ") else {
        return false;
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0
        && rest[digits..]
            .strip_prefix(": open failed: connect failed: ")
            .is_some_and(|error| {
                UNREACHABLE.iter().any(|words| error.contains(words))
                    || error.contains(JUMP_TIMED_OUT)
            })
}

impl Diagnostics {
    /// The end of what ssh wrote.
    pub(super) fn tail(&self) -> &[u8] {
        &self.tail
    }
    pub(super) fn observe(&mut self, bytes: &[u8]) {
        self.tail.extend_from_slice(bytes);
        if self.tail.len() > super::notice::TAIL {
            self.tail.drain(..self.tail.len() - super::notice::TAIL);
        }
        let text = String::from_utf8_lossy(&self.tail).to_ascii_lowercase();
        self.host_key |= text.contains("host key verification failed")
            || text.contains("remote host identification has changed");
        self.authentication |= ["publickey", "password", "keyboard-interactive"]
            .iter()
            .any(|method| text.contains(&format!("permission denied ({method}")));
        // ssh lists the methods in the server's order, so "gssapi-with-mic" may
        // come first; a client that offers too many keys is cut off instead.
        self.authentication |= text.lines().any(|line| {
            super::said::permission_denied(line).is_some()
                || (line.starts_with("received disconnect from ")
                    && line.contains(": too many authentication failures"))
        });
        self.unreachable |= text.lines().any(ssh_unreachable);
    }
    pub(super) fn failure(&self) -> DiscoveryError {
        let said = Said::from_stderr(&self.tail);
        if self.host_key {
            DiscoveryError::HostKey(said)
        } else if self.authentication {
            DiscoveryError::Authentication(said)
        } else if self.unreachable {
            DiscoveryError::Unreachable(said)
        } else {
            DiscoveryError::Exit(said)
        }
    }
}

fn drain(
    reader: &mut impl Read,
    mut observe: impl FnMut(&[u8]) -> Result<(), DiscoveryError>,
) -> Result<bool, DiscoveryError> {
    let mut buffer = [0; 4096];
    for _ in 0..8 {
        match reader.read(&mut buffer) {
            Ok(0) => return Ok(true),
            Ok(count) => observe(&buffer[..count])?,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(false),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(false)
}

#[cfg(test)]
#[path = "discovery_tests.rs"]
mod tests;
