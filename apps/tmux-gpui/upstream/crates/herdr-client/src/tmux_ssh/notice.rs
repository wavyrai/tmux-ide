//! Why a connection failed, in the words of the programs that know (#936): the
//! last lines ssh wrote, and the end of the remote daemon's log when ssh got
//! in but the daemon did not answer. Bounded, and redacted before it is kept.
//! Anything can end up in a log file, so only the daemon's own lines are shown,
//! and for the errors of a daemon that can't start a text of the app's own.
//! The log is only read (`tail`); nothing on the machine is started.
use super::{
    ConnectionError, DiscoveryError, Error, RemoteDescriptor, RemoteFailure, SshTarget,
    TransportError, command, discovery, messages, redact, startup,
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
/// The longest component of a log line and the longest path of a log.
const COMPONENT: usize = 40;
const PATH: usize = 240;
/// How much of ssh's stderr is kept.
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
    log: Log,
}
/// The end of the remote daemon's log, as far as it may be shown.
#[derive(Clone, Default, PartialEq, Eq)]
struct Log {
    lines: Vec<String>,
    /// Why the daemon didn't start, when that ends the log (`startup`).
    start: Option<String>,
    /// Where it is, when it says something that may not be shown.
    at: Option<String>,
}
impl Log {
    /// From the end of a log; `at` says where that is.
    fn read(bytes: &[u8], known: &[&str], at: impl FnOnce() -> String) -> Self {
        let text = String::from_utf8_lossy(bytes);
        let said: Vec<&str> = text.split('\n').filter(|l| !l.trim().is_empty()).collect();
        let start = startup::last(&said);
        // Its end is shown, and no start error was left out for being old.
        let whole = said.last().is_none_or(|end| entry(end, known).is_some())
            && !said.iter().any(|line| startup::line(line).is_some());
        Self {
            lines: entries(&said, known),
            at: (start.is_none() && !whole).then(at),
            start,
        }
    }
}
impl fmt::Debug for Notice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Notice")
            .field("ssh_lines", &self.ssh.len())
            .field("log_lines", &self.log.lines.len())
            .finish()
    }
}
impl Notice {
    /// The notice for the user to read and copy.
    pub fn text(&self) -> String {
        let mut parts = Vec::new();
        for (title, lines) in [
            ("SSH said:", &self.ssh),
            ("The end of the log on that machine:", &self.log.lines),
        ] {
            if !lines.is_empty() {
                parts.push(format!("{title}\n{}", lines.join("\n")));
            }
        }
        if let Some(start) = &self.log.start {
            parts.push(format!("The last start error in the log:\n{start}"));
        }
        if let Some(at) = &self.log.at {
            parts.push(format!(
                "The log on that machine may say why. Read it there: {at}"
            ));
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
            log: Log::read(log, known, || place(None)),
        }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.ssh.is_empty() && self.log == Log::default()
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
        let line = capped(&redact::line(line, known), LINE);
        // ssh says the same thing for every connection its forward refused.
        if !line.is_empty() && !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.reverse();
    lines
}

fn capped(text: &str, limit: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}
/// The last of `lines` the daemon's logger wrote (`packages/daemon/src/lib/log.ts`).
/// Of each only the time, the level, the component and a fixed message; every
/// other field, and every other line, may hold anything and is dropped.
fn entries(lines: &[&str], known: &[&str]) -> Vec<String> {
    let entries = lines.iter().rev().filter_map(|line| entry(line, known));
    let mut entries: Vec<String> = entries.take(LOG_LINES).collect();
    entries.reverse();
    entries
}
fn entry(line: &str, known: &[&str]) -> Option<String> {
    let line: serde_json::Value = serde_json::from_str(line).ok()?;
    let field = |name: &str| line.get(name)?.as_str();
    let at = chrono::DateTime::parse_from_rfc3339(field("ts")?).ok()?;
    let level = field("level")?;
    if !["debug", "info", "warn", "error"].contains(&level) {
        return None;
    }
    let (component, message) = (field("component")?, field("msg")?);
    let at = at.to_utc().format("%Y-%m-%dT%H:%M:%SZ");
    if messages::fixed(component, message) {
        return Some(format!("{at} {level} {component}: {message}"));
    }
    let component = capped(&redact::line(component, known), COMPONENT);
    Some(format!("{at} {level} {component}"))
}

type Logs = Mutex<Vec<(String, Instant, Log)>>;
static LOGS: Logs = Mutex::new(Vec::new());
/// The end of the daemon's log on `target`, read over ssh, or where it is when
/// its end may not be shown; empty when there is none, or it can't be
/// read in time.
fn log(
    target: &SshTarget,
    descriptor: Option<&RemoteDescriptor>,
    known: &[&str],
    cancelled: &AtomicBool,
) -> Log {
    let recent = |logs: &mut Vec<(String, Instant, Log)>| {
        logs.retain(|(_, at, _)| at.elapsed() < LOG_FRESH);
        logs.iter()
            .find(|(known, ..)| known == target.as_str())
            .map(|(_, _, log)| log.clone())
    };
    if let Some(log) = recent(&mut LOGS.lock().unwrap_or_else(PoisonError::into_inner)) {
        return log;
    }
    let files = descriptor.and_then(RemoteDescriptor::log_files);
    if files.as_ref().is_some_and(Vec::is_empty) {
        // This daemon says it writes no file.
        return Log::default();
    }
    let read = discovery::execute(
        command::log_command(target, files.as_deref().unwrap_or_default()),
        cancelled,
        Instant::now() + LOG_LIMIT,
        &mut discovery::Diagnostics::default(),
    );
    if cancelled.load(Ordering::Acquire) {
        return Log::default();
    }
    // A read that failed counts too: it may have hung for the whole limit.
    let bytes = read.unwrap_or_default();
    let log = Log::read(&bytes, known, || place(files.as_deref()));
    let mut logs = LOGS.lock().unwrap_or_else(PoisonError::into_inner);
    logs.retain(|(known, ..)| known != target.as_str());
    logs.push((target.as_str().to_owned(), Instant::now(), log.clone()));
    log
}
/// The files a log was read from, for a person to open there.
fn place(files: Option<&[String]>) -> String {
    match files {
        Some(files) => files
            .iter()
            .map(|file| capped(&redact::visible(file), PATH))
            .collect::<Vec<_>>()
            .join(" or "),
        None => command::SERVICE_LOGS
            .map(|file| format!("~/{file}"))
            .join(" or "),
    }
}

#[cfg(test)]
#[path = "notice_tests.rs"]
mod tests;
