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

/// A message of the component `logged` names, as the daemon's source has it.
const FIXED: &str = "stop missed the signal deadline; exiting anyway";
/// A line as the daemon's logger writes it (`packages/daemon/src/lib/log.ts`).
fn logged(level: &str, msg: &str) -> String {
    serde_json::json!({
        "ts": "2026-10-25T02:03:04.567Z", "level": level, "component": "daemon-lifecycle",
        "msg": msg, "pid": 123, "version": "2.9.32", "cookie": "a FIELD", "err": "a FIELD",
    })
    .to_string()
        + "\n"
}
/// ssh is in and its forward never carries a connection: both sides' last
/// words show, without the daemon's token.
#[test]
fn a_forward_that_never_gets_ready_shows_what_ssh_and_the_daemon_said() {
    let machine = Machine::new(
        &descriptor(),
        "echo 'channel 2: open failed: connect failed: Connection refused' >&2; exec /bin/sleep 60",
    );
    let log = logged("info", FIXED) + &logged("info", "FIELD").repeat(40);
    let end = [
        logged("warn", &format!("auth {TOKEN} accepted")),
        logged("error", FIXED),
    ];
    machine.write("daemon's.log", &format!("{log}{}", end.concat()));
    let error = machine.connect();
    assert!(
        matches!(error.cause(), TransportError::Timeout),
        "{error:?}"
    );
    let text = error.notice().unwrap().text();
    assert!(text.contains("channel 2: open failed: connect failed: Connection refused"));
    assert!(
        text.ends_with(&format!(
            "2026-10-25T02:03:04Z info daemon-lifecycle\n\
             2026-10-25T02:03:04Z warn daemon-lifecycle\n\
             2026-10-25T02:03:04Z error daemon-lifecycle: {FIXED}"
        )),
        "{text}"
    );
    // Its last twelve lines, and of the others nothing.
    assert_eq!(text.matches("daemon-lifecycle").count(), LOG_LINES);
    assert!(
        text.matches(FIXED).count() == 1 && !text.contains("FIELD"),
        "{text}"
    );
    for shown in [&text, &format!("{error:?}"), &format!("{error}")] {
        assert!(!shown.contains(TOKEN) && !shown.contains(&TOKEN[..20]));
    }
    assert!(!format!("{error:?}").contains(FIXED));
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
    machine.write(".tmux-ide/service.stderr.log", &logged("error", FIXED));
    command::fake::set(Some(machine.root.join("ssh")));
    let read = |cancelled| log(&machine.target, None, &[], &AtomicBool::new(cancelled));
    assert!(read(true) == Log::default());
    assert_eq!(
        read(false).lines,
        [format!(
            "2026-10-25T02:03:04Z error daemon-lifecycle: {FIXED}"
        )]
    );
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
    machine.write(".tmux-ide/service.stdout.log", &logged("error", FIXED));
    let error = machine.connect();
    assert!(matches!(
        error.cause(),
        TransportError::Discovery(DiscoveryError::Descriptor(Error::Remote(
            RemoteFailure::DaemonMissing
        )))
    ));
    assert_eq!(
        error.notice().unwrap().text(),
        format!(
            "The end of the log on that machine:\n2026-10-25T02:03:04Z error daemon-lifecycle: {FIXED}"
        )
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
/// Anything can end up in a log file. Only the daemon's own lines are shown,
/// and of those only what the logger itself writes on each.
#[test]
fn only_the_daemons_own_log_lines_are_read_and_only_four_of_their_fields() {
    let with = |key: &str, value: serde_json::Value| {
        let mut line: serde_json::Value = serde_json::from_str(&logged("info", FIXED)).unwrap();
        line[key] = value;
        line.to_string()
    };
    for foreign in [
        "Error: password two SECRET".to_owned(),
        "\"SECRET\"".into(),
        "[\"SECRET\"]".into(),
        "{\"msg\":\"SECRET\"}".into(),
        format!("prefix {}", logged("info", "SECRET")),
        with("ts", "yesterday SECRET".into()),
        with("ts", 5.into()),
        with("level", "SECRET".into()),
        with("component", serde_json::json!({"SECRET": 1})),
        with("msg", serde_json::json!(["SECRET"])),
        with("msg", serde_json::Value::Null),
        // Half a line, as the end of a file that is being written.
        logged("info", "SECRET")[..90].to_owned(),
    ] {
        assert_eq!(entries(&[&foreign], &[]), [""; 0], "{foreign}");
    }
    let shown = format!("2026-10-25T02:03:04Z info daemon-lifecycle: {FIXED}");
    assert_eq!(entries(&[&logged("info", FIXED)], &[]), [&*shown]);
    for extra in ["note", "authToken", "2026"] {
        let line = with(extra, "SECRET".into());
        assert_eq!(entries(&[&line], &[]), [&*shown]);
    }
    // Each part is bounded, redacted and free of control characters.
    let mut line: serde_json::Value = serde_json::from_str(&logged("warn", "x")).unwrap();
    line["component"] = format!("\u{1b}[31mtoken=SECRET {}", "c ".repeat(99)).into();
    let shown = entries(&[&line.to_string()], &[]).remove(0);
    assert!(shown.contains(" warn token=[redacted]"), "{shown}");
    assert!(shown.chars().count() < 80, "{shown}");
    assert!(!shown.contains("SECRET") && !shown.contains(char::is_control));
}
/// The review of c03371b73: a message may carry a path, a command or another
/// program's words. Only one that is fixed in the daemon's source shows.
#[test]
fn a_message_with_anything_of_its_own_does_not_show() {
    let line = |component: &str, msg: &str| {
        let mut line: serde_json::Value = serde_json::from_str(&logged("warn", msg)).unwrap();
        line["component"] = component.into();
        entries(&[&line.to_string()], &[]).remove(0)
    };
    let at = "2026-10-25T02:03:04Z warn";
    for (component, msg) in [
        // As the real daemon wrote it when tmux was missing.
        (
            "chat",
            "chat panes: tmux could not be listed, so no chat was restored: TmuxError: /home/me",
        ),
        ("auth", "Unsupported key type: ssh-rsa"),
        ("daemon-lifecycle", "FIXED"),
        ("daemon-lifecycle", &format!("{FIXED} /home/me")),
        ("daemon-lifecycle", &format!("/home/me {FIXED}")),
        ("daemon-lifecycle", &format!("{FIXED}\n")),
        ("daemon-lifecycle", ""),
        // Another component's words.
        ("chat", FIXED),
    ] {
        assert_eq!(line(component, msg), format!("{at} {component}"));
    }
    assert_eq!(
        line("daemon-lifecycle", FIXED),
        format!("{at} daemon-lifecycle: {FIXED}")
    );
}
/// What a daemon that can't start leaves in its log, provoked in the real one
/// (macOS, Node.js 24; the old Node.js is 22), and the line that says why.
const STARTS: [(&str, &str); 7] = [
    (PORT, PORT),
    (
        "Invalid daemon port: 99999\n",
        "Invalid daemon port: 99999\n",
    ),
    (
        "Failed to bind daemon on port 81\n",
        "Failed to bind daemon on port 81\n",
    ),
    (
        "Canonical daemon metadata at /home/me/.tmux-ide/daemon.json is malformed-json. Its owner is not proven dead, so another daemon will not be started.\n",
        "Canonical daemon metadata at /home/me/.tmux-ide/daemon.json is malformed-json. Its owner is not proven dead, so another daemon will not be started.\n",
    ),
    (
        "Matching supervisor reservation required before startup; run daemon reserve-supervisor <id> in this namespace first.\n",
        "Matching supervisor reservation required before startup; run daemon reserve-supervisor <id> in this namespace first.\n",
    ),
    (
        "tmux-ide needs Node.js 24 or newer; this is Node.js 22.23.1.\nUpgrade Node.js, or use the installer, which brings its own runtime:\n  curl -fsSL https://tmux-ide.com/install.sh | sh\n",
        "tmux-ide needs Node.js 24 or newer; this is Node.js 22.23.1.\n",
    ),
    (CRASH, "Error [ERR_MODULE_NOT_FOUND]: x\n"),
];
const PORT: &str = "Port 4111 is already in use\n";
const CRASH: &str = r"node:internal/modules/package_json_reader:316
  throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);
        ^

Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from /home/me/bin/cli.js
    at Object.getPackageJSONURL (node:internal/modules/package_json_reader:316:9)
    at packageResolve (node:internal/modules/esm/resolve:768:81)
    at #link (node:internal/modules/esm/module_job:208:49) {
  code: 'ERR_MODULE_NOT_FOUND'
}

Node.js v24.11.1
";
/// A crash nobody knows: Node.js names no code of its own.
const UNKNOWN: &str = r"file:///home/me/bin/cli.js:9
throw new Error('hunter2');
      ^

Error: hunter2
    at file:///home/me/bin/cli.js:9:7
    at ModuleJob.run (node:internal/modules/esm/module_job:343:25)

Node.js v24.11.1
";
const FILE: &str = "The log on that machine may say why. Read it there: ~/.tmux-ide/service.stderr.log or ~/.tmux-ide/service.stdout.log";
fn shown(log: &str) -> String {
    Notice::read(&[], log.as_bytes(), &[]).text()
}
fn known(line: &str) -> String {
    startup::line(line.trim_end()).unwrap()
}
/// #936: each start error the daemon prints ends its log, and shows once
/// however often its service starts it again. It has no time, so it is not
/// said to be new.
#[test]
fn a_start_error_that_ends_the_log_shows() {
    for (output, line) in STARTS {
        let start = format!("The last start error in the log:\n{}", known(line));
        for log in [
            output.to_owned(),
            output.repeat(20),
            format!("{output}\n \n"),
        ] {
            assert_eq!(shown(&log), start, "{log}");
        }
        assert_eq!(shown(&format!("{PORT}{UNKNOWN}{output}")), start);
        // The daemon's own lines before it stay beside it.
        let log = format!("{}{output}", logged("info", "started"));
        let text = shown(&log);
        assert!(text.contains("Z info daemon-lifecycle"), "{text}");
        assert!(text.ends_with(&start), "{text}");
    }
}
/// The review of c03371b73: an old "port in use" stood for today's crash.
#[test]
fn a_start_error_with_anything_after_it_is_old_and_the_file_is_named() {
    let after = [
        UNKNOWN.to_owned(),
        "hunter2\n".into(),
        "    hunter2\n".into(),
        "}\n".into(),
        "Node.js v24.11.1\nhunter2\n".into(),
        "    at hunter2\n  hunter2\n".into(),
        "    at x {\n  code: 'x'\nhunter2\n}\n".into(),
        logged("info", "started"),
    ];
    for (output, line) in STARTS {
        for after in &after {
            let text = shown(&format!("{output}{after}"));
            assert!(!text.contains(&known(line)), "{output}{after}: {text}");
            assert!(text.ends_with(FILE), "{output}{after}: {text}");
            assert!(!text.contains("hunter2"), "{text}");
        }
    }
    // Node.js's own lines belong to its own error only.
    for (output, line) in &STARTS[..6] {
        let text = shown(&format!("{output}Node.js v24.11.1\n"));
        assert!(!text.contains(&known(line)), "{text}");
    }
    // Of its own error only what it prints there, in that order.
    let error = "Error [ERR_X]: x\n    at a (b:1:2)";
    for (rest, whole) in [
        ("", true),
        ("\n    at c", true),
        ("\nNode.js v24.11.1", true),
        (" {\n  code: 'ERR_X'\n}\n\nNode.js v24.11.1", true),
        ("\n  code: 'ERR_X'\n}", false),
        (" {\n  code: 'ERR_X'\nhunter2", false),
        (" {\n  code: 'ERR_X'\n  hunter2", false),
        ("\nhunter2\n    at c", false),
    ] {
        let text = shown(&format!("{error}{rest}\n"));
        assert_eq!(text.contains("the error ERR_X."), whole, "{rest}: {text}");
        assert_eq!(text.ends_with(FILE), !whole, "{rest}: {text}");
    }
    // The daemon's lines may be older than what it doesn't say.
    let text = shown(&format!("{}{UNKNOWN}", logged("info", "started")));
    assert!(text.contains("Z info daemon-lifecycle"), "{text}");
    assert!(text.ends_with(FILE), "{text}");
}
/// The whole way: read over ssh, and shown.
#[test]
fn a_daemon_that_cannot_start_says_why() {
    let missing = r#"{"version":1,"error":{"code":"daemon-missing"}}"#;
    let machine = Machine::new(missing, "exit 1");
    machine.write(".tmux-ide/service.stderr.log", &PORT.repeat(20));
    assert_eq!(
        machine.connect().notice().unwrap().text(),
        format!("The last start error in the log:\n{}", known(PORT))
    );
}
/// A log with nothing of the daemon's own in it: where it is, not what it says.
#[test]
fn a_log_with_other_text_only_is_named_and_not_shown() {
    let missing = r#"{"version":1,"error":{"code":"daemon-missing"}}"#;
    let machine = Machine::new(missing, "exit 1");
    machine.write(
        ".tmux-ide/service.stderr.log",
        "Port 4111 is already in use by hunter2\n",
    );
    let text = machine.connect().notice().unwrap().text();
    assert!(!text.contains("4111"), "{text}");
    assert!(text.contains("~/.tmux-ide/service.stderr.log"), "{text}");
    // A daemon that says where it writes is quoted.
    let machine = Machine::new(&descriptor(), "exec /bin/sleep 60");
    machine.write("daemon's.log", "plain\n");
    let text = machine.connect().notice().unwrap().text();
    let file = machine.root.join("daemon's.log");
    assert!(text.contains(&file.display().to_string()), "{text}");
    assert!(!text.contains("plain"), "{text}");
}
