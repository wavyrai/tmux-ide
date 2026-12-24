//! A program in place of ssh runs the remote command here, in a home of its
//! own, with its own `tmux-ide`: the real scripts, no network.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_ssh::RemoteTransport;
use std::{os::unix::fs::PermissionsExt, path::PathBuf};

const TOKEN: &str = "q7Zk-3f_0aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567";
struct Machine {
    root: PathBuf,
    target: SshTarget,
}
impl Machine {
    /// `forward` is what its ssh does when asked for a forward.
    fn new(answer: &str, forward: &str) -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tmux-ide-notice-{id}"));
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join(".tmux-ide")).unwrap();
        let machine = Self {
            target: SshTarget::parse(&format!("machine-{id}")).unwrap(),
            root,
        };
        machine.write(
            "answer",
            &answer.replace("$ROOT", &machine.root.display().to_string()),
        );
        machine.program("bin/tmux-ide", "cat \"$HOME/answer\"");
        machine.program(
            "ssh",
            &format!(
                r#"root=$(dirname "$0"); forward=
for last in "$@"; do [ "$last" = -N ] && forward=1; done
echo run >> "$root/calls"
if [ -n "$forward" ]; then {forward}; fi
HOME=$root PATH=$root/bin:/usr/bin:/bin exec /bin/sh -c "$last""#
            ),
        );
        machine
    }
    fn write(&self, name: &str, text: &str) {
        std::fs::write(self.root.join(name), text).unwrap();
    }
    fn program(&self, name: &str, script: &str) {
        self.write(name, &format!("#!/bin/sh\n{script}\n"));
        std::fs::set_permissions(self.root.join(name), PermissionsExt::from_mode(0o700)).unwrap();
    }
    fn calls(&self) -> usize {
        std::fs::read_to_string(self.root.join("calls"))
            .unwrap_or_default()
            .lines()
            .count()
    }
    fn connect(&self) -> TransportError {
        command::fake::set(Some(self.root.join("ssh")));
        let result = RemoteTransport::connect(
            &self.target,
            None,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_millis(1500),
        );
        command::fake::set(None);
        result.err().unwrap()
    }
}
impl Drop for Machine {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}
fn descriptor() -> String {
    serde_json::json!({"version": 1, "daemon": {
        "pid": 123, "port": 4111, "protocolVersion": 4, "productVersion": "2.9.32",
        "instanceId": "d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt": "2026-10-25T02:00:00Z", "bindHostname": "127.0.0.1", "authToken": TOKEN,
        "provenance": {"launcher": "headless", "supervisor": "launchd", "parentPid": 1,
            "stdout": {"kind": "null"},
            "stderr": {"kind": "file", "path": "$ROOT/daemon's.log"}},
    }})
    .to_string()
}

/// ssh is in and its forward never carries a connection: both sides' last
/// words show, without the daemon's token.
#[test]
fn a_forward_that_never_gets_ready_shows_what_ssh_and_the_daemon_said() {
    let machine = Machine::new(
        &descriptor(),
        "echo 'channel 2: open failed: connect failed: Connection refused' >&2; exec /bin/sleep 60",
    );
    let log: String = (0..40).map(|n| format!("line {n}\n")).collect();
    machine.write(
        "daemon's.log",
        &format!("{log}auth {TOKEN} accepted\nError: tmux server lost\n"),
    );
    let error = machine.connect();
    assert!(
        matches!(error.cause(), TransportError::Timeout),
        "{error:?}"
    );
    let text = error.notice().unwrap().text();
    assert!(text.contains("channel 2: open failed: connect failed: Connection refused"));
    assert!(
        text.contains("auth [redacted] accepted\nError: tmux server lost"),
        "{text}"
    );
    assert!(
        text.contains("line 39") && !text.contains("line 1\n"),
        "{text}"
    );
    for shown in [&text, &format!("{error:?}"), &format!("{error}")] {
        assert!(!shown.contains(TOKEN) && !shown.contains(&TOKEN[..20]));
    }
    assert!(!format!("{error:?}").contains("tmux server lost"));
    // The next try within a minute does not ask for the log again.
    let calls = machine.calls();
    assert_eq!(calls, 3);
    assert_eq!(machine.connect().notice(), error.notice());
    assert_eq!(machine.calls(), calls + 2);
}
/// A log that can't be read, or says nothing, is not asked for again within a
/// minute: a read that hangs costs a try 3 s.
#[test]
fn a_failed_log_read_is_remembered_and_a_hanging_one_is_cut_off() {
    let missing = r#"{"version":1,"error":{"code":"daemon-missing"}}"#;
    let hangs = Machine::new(missing, "exit 1");
    // Only the log is slow: the discovery command names tmux-ide.
    let ssh = std::fs::read_to_string(hangs.root.join("ssh")).unwrap();
    hangs.write(
        "ssh",
        &ssh.replacen(
            "if [ -n",
            "case \"$last\" in *remote-daemon-info*) ;; *) exec sleep 30;; esac\nif [ -n",
            1,
        ),
    );
    let started = Instant::now();
    assert!(hangs.connect().notice().is_none());
    let took = started.elapsed();
    assert!(
        took >= Duration::from_millis(2_500),
        "gave up after {took:?}"
    );
    assert!(took < Duration::from_secs(8), "waited {took:?}");
    let empty = Machine::new(missing, "exit 1");
    empty.connect();
    for (machine, name) in [(&hangs, "a hanging log"), (&empty, "an empty log")] {
        for _ in 0..3 {
            machine.connect();
        }
        assert_eq!(machine.calls(), 4 + 1, "{name} was read again");
    }
    assert!(started.elapsed() < took + Duration::from_secs(3));
}
/// Going away while the log is read says nothing about the log.
#[test]
fn a_cancelled_log_read_is_not_remembered() {
    let machine = Machine::new("", "exit 1");
    machine.write(".tmux-ide/service.stderr.log", "stopped\n");
    command::fake::set(Some(machine.root.join("ssh")));
    let read = |cancelled| log(&machine.target, None, &[], &AtomicBool::new(cancelled));
    assert!(read(true).is_empty());
    assert_eq!(read(false), ["stopped"]);
    command::fake::set(None);
}
/// No daemon runs there: the service's own log, and nothing is started.
#[test]
fn a_machine_without_a_daemon_shows_the_service_log() {
    let machine = Machine::new(
        r#"{"version":1,"error":{"code":"daemon-missing"}}"#,
        "exit 1",
    );
    machine.write(".tmux-ide/service.stderr.log", "");
    machine.write(
        ".tmux-ide/service.stdout.log",
        "stopped: port 4111 is taken\n",
    );
    let error = machine.connect();
    assert!(matches!(
        error.cause(),
        TransportError::Discovery(DiscoveryError::Descriptor(Error::Remote(
            RemoteFailure::DaemonMissing
        )))
    ));
    assert_eq!(
        error.notice().unwrap().text(),
        "The end of the log on that machine:\nstopped: port 4111 is taken"
    );
    assert_eq!(machine.calls(), 2);
}
/// ssh or the remote command failed by itself: its words are enough, and no
/// second ssh runs.
#[test]
fn a_failed_command_shows_its_last_lines_only() {
    let machine = Machine::new("", "exit 1");
    machine.program(
        "bin/tmux-ide",
        "for n in 1 2 3 4 5 6 7; do echo \"line $n\" >&2; done; echo 'token=abc123 refused' >&2; exit 3",
    );
    let error = machine.connect();
    assert!(matches!(
        error.cause(),
        TransportError::Discovery(DiscoveryError::Exit(_))
    ));
    assert_eq!(
        error.notice().unwrap().text(),
        "SSH said:\nline 4\nline 5\nline 6\nline 7\ntoken=[redacted] refused"
    );
    assert_eq!(machine.calls(), 1);
}
/// A forward that ends says ssh's reason, also what it wrote just before.
#[test]
fn a_forward_that_ends_keeps_sshs_last_words() {
    let machine = Machine::new(
        &descriptor(),
        "echo 'Permission denied (publickey).' >&2; exit 255",
    );
    let error = machine.connect();
    let TransportError::Tunnel(crate::tmux_ssh::TunnelError::Authentication(said)) = error.cause()
    else {
        panic!("{error:?}");
    };
    assert_eq!(said.line(), Some("Permission denied (publickey)."));
    assert!(error.notice().unwrap().text().contains("Permission denied"));
}
#[test]
fn a_cut_first_line_and_an_endless_line_are_bounded() {
    let mut bytes = format!("{}\nwhole\n", &TOKEN[5..25]).into_bytes();
    assert_eq!(lines(&bytes, 9, &[TOKEN]).len(), 2);
    bytes.extend(
        std::iter::repeat_n(b'x', 10)
            .chain(*b"\n")
            .cycle()
            .take(TAIL),
    );
    assert!(
        !lines(&bytes, 999, &[TOKEN])
            .iter()
            .any(|l| l.contains(&TOKEN[5..25]))
    );
    assert_eq!(
        lines(b"same\nother\nsame\nsame\n", 5, &[]),
        ["other", "same"]
    );
    let long = "word ".repeat(200);
    assert_eq!(lines(long.as_bytes(), 1, &[])[0].chars().count(), LINE + 1);
}
