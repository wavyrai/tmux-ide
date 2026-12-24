use super::{Error, RemoteDescriptor};
use std::process::Command;
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SshTarget(String);
impl SshTarget {
    pub fn parse(value: &str) -> Result<Self, Error> {
        fn name(s: &str) -> bool {
            s.as_bytes()
                .first()
                .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        }
        let (user, host) = value
            .split_once('@')
            .map_or((None, value), |(u, h)| (Some(u), h));
        let host_valid = name(host)
            || host
                .strip_prefix('[')
                .and_then(|v| v.strip_suffix(']'))
                .is_some_and(|v| {
                    !v.is_empty() && v.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
                });
        if value.len() > 255 || user.is_some_and(|u| !name(u)) || !host_valid {
            return Err(Error::Target);
        }
        Ok(Self(value.into()))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
const DISCOVER: &str = r#"export PATH="${PATH:-/usr/bin:/bin}:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$HOME/.npm-global/bin"; exec tmux-ide remote-daemon-info --json"#;
/// The end of the file written last, of `set --`'s files that hold anything.
const LOG_TAIL: &str = r#"ls -t -- "$@" 2>/dev/null | while IFS= read -r file; do if [ -f "$file" ] && [ -s "$file" ]; then tail -c 16384 "$file"; break; fi; done"#;
/// Where in the home a daemon that runs as a service writes, unless it says
/// otherwise.
#[cfg(unix)]
pub(super) const SERVICE_LOGS: [&str; 2] = [
    ".tmux-ide/service.stderr.log",
    ".tmux-ide/service.stdout.log",
];

/// `ssh`, from the PATH. A test puts its own program in its place.
fn ssh() -> Command {
    #[cfg(test)]
    if let Some(program) = fake::program() {
        return Command::new(program);
    }
    Command::new("ssh")
}
/// Read-only remote discovery. No shell profile, installer or daemon bootstrap.
pub fn discovery_command(target: &SshTarget) -> Command {
    remote_script(target, DISCOVER)
}
/// What ssh would do for `target`, as its config says. Connects to nothing.
#[cfg(unix)]
pub(super) fn resolve_command(target: &SshTarget) -> Command {
    let mut command = ssh();
    command.args(["-G", "--", target.as_str()]);
    command
}
/// Reads the end of the daemon's log, for a failed connection's notice. Only
/// reads: `files` as the daemon named them, else the service's own.
#[cfg(unix)]
pub(super) fn log_command(target: &SshTarget, files: &[String]) -> Command {
    let files = if files.is_empty() {
        SERVICE_LOGS
            .map(|file| format!("\"$HOME/{file}\""))
            .join(" ")
    } else {
        files
            .iter()
            .map(|file| shell_quote(file))
            .collect::<Vec<_>>()
            .join(" ")
    };
    remote_script(target, &format!("set -- {files}; {LOG_TAIL}"))
}
fn remote_script(target: &SshTarget, script: &str) -> Command {
    let mut command = ssh();
    command.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ForkAfterAuthentication=no",
        "--",
        target.as_str(),
    ]);
    command.arg(format!("/bin/sh -c {}", shell_quote(script)));
    command
}
/// Construction is not connection verification. The future transport must gate
/// credentials on each actual upstream connection, not merely probe this port once.
pub fn tunnel_command(
    target: &SshTarget,
    local_port: u16,
    descriptor: &RemoteDescriptor,
) -> Result<Command, Error> {
    if local_port == 0 {
        return Err(Error::Port);
    }
    let mut command = ssh();
    command.args([
        "-N",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-o",
        "ForkAfterAuthentication=no",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-L",
    ]);
    command.arg(format!(
        "127.0.0.1:{local_port}:{}",
        descriptor.forward_target()
    ));
    command.args(["--", target.as_str()]);
    Ok(command)
}
/// Another program in place of ssh, for the tests of one thread.
#[cfg(test)]
pub(crate) mod fake {
    use std::{
        cell::{Cell, RefCell},
        path::PathBuf,
    };
    thread_local!(static PATIENT: Cell<bool> = const { Cell::new(false) });
    /// Waits long for this thread's ssh to say where a name leads.
    pub(crate) fn wait_long(patient: bool) {
        PATIENT.set(patient);
    }
    pub(in super::super) fn patient() -> bool {
        PATIENT.get()
    }
    thread_local!(static PROGRAM: RefCell<Option<PathBuf>> = const { RefCell::new(None) });
    pub(super) fn program() -> Option<PathBuf> {
        PROGRAM.with_borrow(Clone::clone)
    }
    /// Whether a test may ask where a name leads: never the real ssh, which
    /// would read the config of whoever runs the tests. The private sshd
    /// harness puts its own ssh and config in the PATH.
    pub(in super::super) fn answers() -> bool {
        program().is_some() || std::env::var_os("TMUX_IDE_TEST_OWNED_SSH").is_some()
    }
    pub(crate) fn set(program: Option<PathBuf>) {
        PATIENT.set(program.is_some());
        PROGRAM.set(program);
    }
}
#[cfg(test)]
#[path = "command_tests.rs"]
mod tests;

/// `value` as one POSIX shell word.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}
