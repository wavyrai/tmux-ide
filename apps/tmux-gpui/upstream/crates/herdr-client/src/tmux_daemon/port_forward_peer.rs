//! Who is on the other end of a connection to a forwarded port. A forwarded
//! port can't authenticate its clients, so it serves only clients of this OS
//! user: another user on the Mac must not reach a remote dev server through
//! it. A connection whose owner can't be read is refused.
use std::{
    net::SocketAddr,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// Decides whether a client connection belongs to this OS user.
pub trait PeerOwner: Send + Sync + 'static {
    /// `client` is the connecting socket's address, `listener` the forwarded
    /// port's own address, both as the accepted socket reports them.
    fn is_own(&self, client: SocketAddr, listener: SocketAddr) -> bool;
}

/// Asks `lsof` which user owns the client's end of the connection. Without
/// root, `lsof` lists only this user's sockets, so another user's client is
/// never found and is refused.
pub struct LsofPeerOwner {
    uid: u32,
    program: PathBuf,
    deadline: Duration,
}

impl Default for LsofPeerOwner {
    fn default() -> Self {
        Self {
            uid: rustix::process::getuid().as_raw(),
            program: LSOF.into(),
            deadline: LSOF_DEADLINE,
        }
    }
}

const LSOF: &str = "/usr/sbin/lsof";
/// A connection waits at most this long for its owner check; one that can't
/// be answered in time is refused and frees its slot.
const LSOF_DEADLINE: Duration = Duration::from_secs(3);

impl LsofPeerOwner {
    /// Another `lsof` and deadline, for tests of the failure paths.
    #[cfg(test)]
    pub(super) fn with(program: PathBuf, deadline: Duration) -> Self {
        Self {
            program,
            deadline,
            ..Self::default()
        }
    }
    #[cfg(test)]
    pub(super) fn uid(&self) -> u32 {
        self.uid
    }
}

impl PeerOwner for LsofPeerOwner {
    /// Fails closed: an `lsof` that is missing, fails, or misses the deadline
    /// refuses the connection.
    fn is_own(&self, client: SocketAddr, listener: SocketAddr) -> bool {
        let Some(output) = run_lsof(&self.program, self.deadline, client) else {
            return false;
        };
        owner_of(&output, client, listener) == Some(self.uid)
    }
}

fn run_lsof(program: &PathBuf, deadline: Duration, client: SocketAddr) -> Option<String> {
    let selector = match client {
        SocketAddr::V4(address) => format!("-iTCP@{}:{}", address.ip(), address.port()),
        SocketAddr::V6(address) => format!("-iTCP@[{}]:{}", address.ip(), address.port()),
    };
    let mut child = Command::new(program)
        .args(["-nP", &selector, "-F", "un"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + deadline;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut output = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut output).ok()?;
    Some(output)
}

/// How `lsof -nP` prints one end of a TCP socket: `127.0.0.1:3000` or
/// `[::1]:3000`. An IPv4 peer on a dual-stack socket prints plain.
fn printed(address: SocketAddr) -> String {
    match address {
        SocketAddr::V4(address) => format!("{}:{}", address.ip(), address.port()),
        SocketAddr::V6(address) => match address.ip().to_ipv4_mapped() {
            Some(v4) => format!("{v4}:{}", address.port()),
            None => format!("[{}]:{}", address.ip(), address.port()),
        },
    }
}

/// The user that owns the socket whose local end is `client` and whose
/// remote end is `listener`, in `lsof -F un` output: a process prints as
/// `p<pid>`, then `u<uid>`, then each of its files as `f<fd>` and `n<name>`.
/// The listener's own accepted socket prints the same pair the other way
/// round and never matches.
pub(super) fn owner_of(output: &str, client: SocketAddr, listener: SocketAddr) -> Option<u32> {
    let wanted = format!("n{}->{}", printed(client), printed(listener));
    let mut owner = None;
    for line in output.lines() {
        if line.starts_with('p') {
            owner = None;
        } else if let Some(uid) = line.strip_prefix('u') {
            owner = uid.parse::<u32>().ok();
        } else if line == wanted {
            return owner;
        }
    }
    None
}
