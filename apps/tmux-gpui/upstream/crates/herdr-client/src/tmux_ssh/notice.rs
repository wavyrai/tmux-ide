//! Why a connection failed, in the words of the programs that know (#936): the
//! last lines ssh wrote, and the end of the remote daemon's log when ssh got
//! in but the daemon did not answer. Bounded, and redacted before it is kept.
//! The log is only read (`tail`); nothing on the machine is started.
use super::{
    ConnectionError, DiscoveryError, Error, RemoteDescriptor, RemoteFailure, SshTarget,
    TransportError, command, discovery, redact,
};
use std::{
    fmt,
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const SSH_LINES: usize = 5;
const LOG_LINES: usize = 12;
/// The longest line kept, in characters.
const LINE: usize = 240;
/// How much of ssh's stderr is kept, and of the log read.
pub(super) const TAIL: usize = 4096;
/// A log read has its own bound: the connection's may have run out.
const LOG_LIMIT: Duration = Duration::from_secs(3);
/// A machine that keeps failing is asked for its log once in this time, not
/// on every try.
const LOG_FRESH: Duration = Duration::from_secs(60);

/// What was said before a connection failed. `Debug` shows only how much.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Notice {
    ssh: Vec<String>,
    log: Vec<String>,
}
impl fmt::Debug for Notice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Notice")
            .field("ssh_lines", &self.ssh.len())
            .field("log_lines", &self.log.len())
            .finish()
    }
}
impl Notice {
    /// The notice for the user to read and copy.
    pub fn text(&self) -> String {
        let mut parts = Vec::new();
        for (title, lines) in [
            ("SSH said:", &self.ssh),
            ("The end of the log on that machine:", &self.log),
        ] {
            if !lines.is_empty() {
                parts.push(format!("{title}\n{}", lines.join("\n")));
            }
        }
        parts.join("\n")
    }
    /// From raw output, each part oldest first. `known` are secrets to drop
    /// wherever they stand, besides everything that looks like one.
    pub fn read(stderr: &[&[u8]], log: &[u8], known: &[&str]) -> Self {
        let mut ssh: Vec<String> = stderr
            .iter()
            .flat_map(|part| lines(part, SSH_LINES, known))
            .collect();
        ssh.drain(..ssh.len().saturating_sub(SSH_LINES));
        Self {
            ssh,
            log: lines(log, LOG_LINES, known),
        }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.ssh.is_empty() && self.log.is_empty()
    }
}

/// What a try saw before it failed.
#[derive(Default)]
pub(super) struct Evidence {
    /// The end of ssh's stderr: discovery's, then the forward's.
    pub(super) stderr: Vec<Vec<u8>>,
    pub(super) descriptor: Option<std::sync::Arc<RemoteDescriptor>>,
}
impl Evidence {
    /// `error` with what ssh and the machine said about it.
    pub(super) fn explain(
        self,
        target: &SshTarget,
        error: TransportError,
        cancelled: &AtomicBool,
    ) -> TransportError {
        if matches!(
            error,
            TransportError::Cancelled | TransportError::Discovery(DiscoveryError::Cancelled)
        ) {
            return error;
        }
        let token = self.descriptor.as_ref().map(|d| d.credential());
        let known: Vec<&str> = token.into_iter().collect();
        let stderr: Vec<&[u8]> = self.stderr.iter().map(Vec::as_slice).collect();
        let mut notice = Notice::read(&stderr, &[], &known);
        if asks_for_log(&error) {
            notice.log = log(target, self.descriptor.as_deref(), &known, cancelled);
        }
        if notice.is_empty() {
            return error;
        }
        TransportError::Explained {
            error: Box::new(error),
            notice,
        }
    }
}
/// ssh got in and the daemon did not answer as it should: its log may say why.
fn asks_for_log(error: &TransportError) -> bool {
    match error {
        TransportError::Timeout => true,
        TransportError::Connection(error) => !matches!(error, ConnectionError::Port),
        TransportError::Discovery(DiscoveryError::Descriptor(Error::Remote(failure))) => {
            matches!(
                failure,
                RemoteFailure::DaemonMissing | RemoteFailure::Unavailable
            )
        }
        _ => false,
    }
}
/// The last `count` different lines that say something, each redacted, then cut.
fn lines(bytes: &[u8], count: usize, known: &[&str]) -> Vec<String> {
    let text = String::from_utf8_lossy(bytes);
    let mut text: &str = &text;
    if bytes.len() >= TAIL {
        // The first line was cut: half a credential is not recognised.
        text = text.split_once('\n').map_or("", |(_, rest)| rest);
    }
    let mut lines: Vec<String> = Vec::new();
    for line in text.split(['\n', '\r']).rev() {
        if lines.len() == count {
            break;
        }
        let line = redact::line(line, known);
        let line = match line.trim().char_indices().nth(LINE) {
            Some((end, _)) => format!("{}…", &line.trim()[..end]),
            None => line.trim().to_owned(),
        };
        // ssh says the same thing for every connection its forward refused.
        if !line.is_empty() && !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.reverse();
    lines
}

type Logs = Mutex<Vec<(String, Instant, Vec<String>)>>;
static LOGS: Logs = Mutex::new(Vec::new());
/// The end of the daemon's log on `target`, read over ssh; empty when there is
/// none, or it can't be read in time.
fn log(
    target: &SshTarget,
    descriptor: Option<&RemoteDescriptor>,
    known: &[&str],
    cancelled: &AtomicBool,
) -> Vec<String> {
    let recent = |logs: &mut Vec<(String, Instant, Vec<String>)>| {
        logs.retain(|(_, at, _)| at.elapsed() < LOG_FRESH);
        logs.iter()
            .find(|(known, ..)| known == target.as_str())
            .map(|(_, _, lines)| lines.clone())
    };
    if let Some(lines) = recent(&mut LOGS.lock().unwrap_or_else(PoisonError::into_inner)) {
        return lines;
    }
    let files = descriptor.and_then(RemoteDescriptor::log_files);
    if files.as_ref().is_some_and(Vec::is_empty) {
        // This daemon says it writes no file.
        return Vec::new();
    }
    let read = discovery::execute(
        command::log_command(target, files.as_deref().unwrap_or_default()),
        cancelled,
        Instant::now() + LOG_LIMIT,
        &mut discovery::Diagnostics::default(),
    );
    if cancelled.load(Ordering::Acquire) {
        return Vec::new();
    }
    // A read that failed counts too: it may have hung for the whole limit.
    let lines = read.map_or_else(|_| Vec::new(), |bytes| lines(&bytes, LOG_LINES, known));
    let mut logs = LOGS.lock().unwrap_or_else(PoisonError::into_inner);
    logs.retain(|(known, ..)| known != target.as_str());
    logs.push((target.as_str().to_owned(), Instant::now(), lines.clone()));
    lines
}

#[cfg(test)]
#[path = "notice_tests.rs"]
mod tests;
