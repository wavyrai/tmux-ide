#![allow(clippy::unwrap_used)]
use super::line;
use std::path::Path;

const PORT: &str = "Port 4111 is already in use on that machine, so Tmux IDE couldn't start there. Stop what uses the port, then start Tmux IDE there again.";
const INVALID: &str = "Tmux IDE couldn't start on that machine: 99999 is not a valid port. Choose one from 1 to 65535, then start it there again.";
const BIND: &str = "Tmux IDE couldn't open port 4111 on that machine. Check that it may use that port, then start it there again.";
const RECORD: &str = "Tmux IDE couldn't start on that machine because of a problem with its details file. Run tmux-ide doctor there.";
const SERVICE: &str = "Tmux IDE couldn't start on that machine because its service isn't set up right. Run tmux-ide daemon service status there.";
const NODE: &str = "Tmux IDE couldn't start on that machine: it needs Node.js 24 or newer and found 22.1.0. Update Node.js there, then start it again.";
const CRASH: &str = "Tmux IDE stopped on that machine with the error ERR_MODULE_NOT_FOUND. Update or reinstall it there, then start it again.";
/// Each line a daemon that can't start prints, and what a person reads of it.
const REAL: [(&str, &str); 14] = [
    ("Port 4111 is already in use", PORT),
    ("Invalid daemon port: 99999", INVALID),
    ("Failed to bind daemon on port 4111", BIND),
    (
        "Canonical daemon metadata at /home/me/.tmux-ide/daemon.json is malformed-json. Its owner is not proven dead, so another daemon will not be started.",
        RECORD,
    ),
    (
        "Canonical daemon metadata at /home/me/.tmux-ide/daemon.json is unsafe-permissions. Permission recovery refused: owner differs. Its owner is not proven dead, so another daemon will not be started.",
        RECORD,
    ),
    (
        "Canonical daemon metadata is invalid-schema: no pid. Refusing to start another owner.",
        RECORD,
    ),
    (
        "Canonical daemon metadata changed while stale state was being removed",
        RECORD,
    ),
    ("Canonical daemon claim is invalid: no pid", RECORD),
    (
        "Matching supervisor reservation required before startup; run daemon reserve-supervisor <id> in this namespace first.",
        SERVICE,
    ),
    (
        "Matching supervisor reservation is required before startup",
        SERVICE,
    ),
    ("Matching supervisor reservation is required", SERVICE),
    (
        "tmux-ide needs Node.js 24 or newer; this is Node.js 22.1.0.",
        NODE,
    ),
    (
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from /home/me/bin/cli.js",
        CRASH,
    ),
    (
        "TypeError [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod'",
        CRASH,
    ),
];

#[test]
fn each_known_startup_error_has_its_own_plain_text() {
    for (real, text) in REAL {
        assert_eq!(line(real).as_deref(), Some(text), "{real}");
    }
}
/// Nothing but the number, the version and the code comes from the log: with
/// a secret anywhere in the line there is the same text, or none.
#[test]
fn a_secret_anywhere_in_a_known_line_never_shows() {
    for (real, text) in REAL {
        let mut places: Vec<usize> = real.match_indices(' ').map(|(at, _)| at).collect();
        places.extend([0, real.len()]);
        for at in places {
            for secret in [" hunter2 ", "hunter2", " 1234567 ", "7", " HUNTER_2 "] {
                let (before, after) = real.split_at(at);
                let shown = line(&format!("{before}{secret}{after}"));
                // One digit more is another port or version, not a secret.
                let number = secret == "7";
                assert!(
                    shown.is_none() || shown.as_deref() == Some(text) || number,
                    "{before}{secret}{after}: {shown:?}"
                );
            }
        }
        for whole in [format!("hunter2 {real}"), format!(" {real}")] {
            assert_eq!(line(&whole), None, "{whole}");
        }
    }
    for after in [
        "Port 4111 is already in use hunter2",
        "Port 4111 is already in use\r",
    ] {
        assert_eq!(line(after), None);
    }
}
#[test]
fn a_number_or_code_that_is_none_is_refused() {
    let long = format!("Error [ERR_{}]: x", "A".repeat(60));
    for wrong in [
        "Port 411111 is already in use",
        "Port  is already in use",
        "Port hunter2 is already in use",
        "Port ４１１１ is already in use",
        "Invalid daemon port: 1234567890",
        "Invalid daemon port: hunter2",
        "Invalid daemon port: -1",
        "Failed to bind daemon on port 411111",
        "tmux-ide needs Node.js 2444 or newer; this is Node.js 22.1.0.",
        "tmux-ide needs Node.js 24 or newer; this is Node.js 22.1.1234567.",
        "tmux-ide needs Node.js 24 or newer; this is Node.js 22.1.0-hunter2.",
        "Error [ERR_hunter2]: x",
        "Error [ERR_A B]: x",
        "Error [AKIAIOSFODNN7EXAMPLE]: x",
        "hunter2Error [ERR_X]: x",
        "Error [ERR_X]",
        &long,
    ] {
        assert_eq!(line(wrong), None, "{wrong}");
    }
}
/// The daemon's own source still says these words.
#[test]
fn the_daemon_still_prints_these_lines() {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../..");
    for (file, words) in [
        (
            "packages/daemon/src/lib/daemon-embed.ts",
            &[
                "`Port ${requestedPort} is already in use`",
                "`Invalid daemon port: ${port}`",
                "`Failed to bind daemon on port ${requestedPort}`",
                "`Canonical daemon metadata is ${existingCanonical.reason}: ${existingCanonical.detail}. `",
                "\"Refusing to start another owner.\"",
                "\"Canonical daemon metadata changed while stale state was being removed\"",
                "`Canonical daemon claim is invalid: ${attempt.detail}`",
                "\"Matching supervisor reservation is required\"",
            ][..],
        ),
        (
            "packages/daemon/src/lib/headless-daemon.ts",
            &[
                "`Invalid daemon port: ${String(value)}`",
                "\"Matching supervisor reservation is required before startup\"",
                "`Canonical daemon metadata at ${getCanonicalDaemonInfoPath()} is ${existing.reason}. `",
                "`Permission recovery refused: ${existing.recoveryDetail}. `",
                "\"Its owner is not proven dead, so another daemon will not be started.\"",
            ],
        ),
        (
            "packages/daemon/src/lib/node-requirement.ts",
            &[
                "`tmux-ide needs Node.js ${MINIMUM_NODE_MAJOR} or newer; this is Node.js ${versions.node}.\\n`",
                "`Upgrade Node.js, or use the installer, which brings its own runtime:\\n`",
                "`  curl -fsSL https://tmux-ide.com/install.sh | sh\\n`",
            ],
        ),
        (
            "bin/cli.ts",
            &[
                "\"Matching supervisor reservation required before startup; run daemon reserve-supervisor <id> in this namespace first.\"",
            ],
        ),
    ] {
        let source = std::fs::read_to_string(repo.join(file)).unwrap();
        for words in words {
            assert!(source.contains(words), "{file} no longer says {words}");
        }
    }
}
