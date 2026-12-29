#![allow(clippy::unwrap_used)]
use super::*;
use std::os::unix::fs::{PermissionsExt, symlink};
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        Self::at("2.9.12")
    }
    fn at(version: &str) -> Self {
        let home = std::env::temp_dir().join(format!("tmux-native-setup-{}", uuid::Uuid::new_v4()));
        let root = home.join(".local/share/tmux-ide");
        let release = root.join("releases/install-Owned1");
        fs::create_dir_all(release.join("node/bin")).unwrap();
        fs::create_dir_all(release.join("npm/lib/node_modules/tmux-ide/bin")).unwrap();
        fs::write(root.join("installer-v1"), b"1\n").unwrap();
        fs::write(release.join(".installer-release-v1"), b"1\n").unwrap();
        fs::write(release.join("node/bin/node"), b"#!/bin/sh\nexit 1\n").unwrap();
        fs::set_permissions(
            release.join("node/bin/node"),
            fs::Permissions::from_mode(0o700),
        )
        .unwrap();
        fs::write(
            release.join("npm/lib/node_modules/tmux-ide/bin/cli.js"),
            b"fixture",
        )
        .unwrap();
        fs::write(
            release.join("npm/lib/node_modules/tmux-ide/package.json"),
            format!(
                r#"{{"name":"tmux-ide","version":"{version}","bin":{{"tmux-ide":"bin/cli.js"}}}}"#
            ),
        )
        .unwrap();
        symlink("releases/install-Owned1", root.join("current")).unwrap();
        Self(home)
    }
    fn installation(&self) -> LocalSetupInstallation {
        resolve_local_setup(&self.0).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[test]
fn read_only_resolution_and_exact_command_sequence() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    let mut calls = Vec::new();
    installation
        .execute(&AtomicBool::new(false), |args, _| {
            calls.push(args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
            Ok(if args == ["--version"] {
                b"tmux-ide v2.9.12\n".to_vec()
            } else {
                br#"{"ok":true,"status":"ready","productVersion":"2.9.12","instanceId":"fixture"}"#
                    .to_vec()
            })
        })
        .unwrap();
    assert_eq!(
        calls,
        vec![vec!["--version"], vec!["update", "--daemon", "--json"]]
    );
}
#[test]
fn changed_installation_between_version_and_setup_never_runs_setup() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    let mut calls = 0;
    let result = installation.execute(&AtomicBool::new(false), |_, _| {
        calls += 1;
        fs::write(&installation.cli, b"changed fixture").unwrap();
        Ok(b"tmux-ide v2.9.12".to_vec())
    });
    assert!(matches!(result, Err(LocalSetupError::Installation)));
    assert_eq!(calls, 1);
}
#[test]
fn unsupported_versions_redirected_files_and_non_managed_roots_are_rejected() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    fs::write(
        installation
            .cli
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("package.json"),
        br#"{"name":"tmux-ide","version":"99.0.0","bin":{"tmux-ide":"bin/cli.js"}}"#,
    )
    .unwrap();
    assert!(matches!(
        resolve_local_setup(&fixture.0),
        Err(LocalSetupError::Unsupported)
    ));
    let fixture = Fixture::new();
    let installation = fixture.installation();
    fs::remove_file(&installation.cli).unwrap();
    symlink(&installation.node, &installation.cli).unwrap();
    assert!(resolve_local_setup(&fixture.0).is_err());
    assert!(matches!(
        resolve_local_setup(Path::new("relative")),
        Err(LocalSetupError::Installation)
    ));
    assert!(matches!(
        resolve_local_setup(&{
            let empty = fixture.0.join("empty-home");
            fs::create_dir(&empty).unwrap();
            empty
        }),
        Err(LocalSetupError::Missing)
    ));
}
#[test]
fn cancellation_and_wrong_version_do_not_execute_setup() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    assert!(matches!(
        installation.execute(&AtomicBool::new(true), |_, _| panic!("must not run")),
        Err(LocalSetupError::Stopped)
    ));
    let mut calls = 0;
    let result = installation.execute(&AtomicBool::new(false), |_, _| {
        calls += 1;
        Ok(b"tmux-ide v2.9.11".to_vec())
    });
    assert!(matches!(result, Err(LocalSetupError::Response)));
    assert_eq!(calls, 1);
}
#[test]
fn private_fixture_process_executes_without_shell_interpolation_and_bounds_output() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    fs::write(&installation.node,b"#!/bin/sh\nif [ \"$2\" = --version ]; then printf 'tmux-ide v2.9.12\\n'; else printf '{\"ok\":true,\"status\":\"ready\",\"productVersion\":\"2.9.12\",\"instanceId\":\"fixture\"}'; fi\n").unwrap();
    fixture.installation().run(&AtomicBool::new(false)).unwrap();
    fs::write(
        &installation.node,
        b"#!/bin/sh\nwhile :; do printf '0123456789012345678901234567890123456789'; done\n",
    )
    .unwrap();
    assert!(matches!(
        fixture.installation().run(&AtomicBool::new(false)),
        Err(LocalSetupError::Response)
    ));
}
#[test]
fn cancellation_reaps_only_the_owned_waiter() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    fs::write(&installation.node, b"#!/bin/sh\nexec /bin/sleep 30\n").unwrap();
    let installation = fixture.installation();
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let stop = cancel.clone();
    let began = Instant::now();
    let worker = std::thread::spawn(move || installation.run(&stop));
    std::thread::sleep(Duration::from_millis(40));
    cancel.store(true, Ordering::Release);
    assert!(matches!(
        worker.join().unwrap(),
        Err(LocalSetupError::Stopped)
    ));
    assert!(began.elapsed() < Duration::from_secs(3));
}
#[test]
fn the_cli_version_this_repository_releases_can_be_set_up() {
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../../package.json");
    let package: serde_json::Value = serde_json::from_slice(&fs::read(package).unwrap()).unwrap();
    let version = package["version"].as_str().unwrap();
    assert_eq!(package["name"], "tmux-ide");
    // Fails when a release moves past SETUP_CLI: widen it once `run`'s CLI contract is checked.
    assert_eq!(
        resolve_local_setup(&Fixture::at(version).0)
            .map(|i| i.version().to_owned())
            .ok(),
        Some(version.to_owned()),
        "CLI {version} is outside SETUP_CLI in local_setup.rs",
    );
}
#[test]
fn setup_accepts_2_9_6_and_every_later_2_x_but_not_the_next_major() {
    for version in [
        "2.9.6",
        "2.9.12",
        "2.9.13",
        "2.9.21",
        "2.9.100",
        "2.9.987654321",
        "2.9.18446744073709551615",
        "2.10.0",
        "2.10.3",
        "2.99.0",
    ] {
        assert!(
            resolve_local_setup(&Fixture::at(version).0).is_ok(),
            "{version}"
        );
    }
    for version in [
        "2.9.5",
        "2.8.40",
        "2.9.21.1",
        "2.9.+21",
        "3.0.0",
        "3.1.4",
        "2.9.22-beta.1",
        "2.10.0-beta.1",
        "2.9.07",
        "2.9.18446744073709551616",
        "2.9",
        "v2.9.21",
        "",
    ] {
        assert!(
            matches!(
                resolve_local_setup(&Fixture::at(version).0),
                Err(LocalSetupError::Unsupported)
            ),
            "{version}"
        );
    }
}
/// A later tool may say more in its answer. Another status, version or shape is
/// never taken for a service that runs.
#[test]
fn a_later_tool_may_say_more_but_not_something_else() {
    let fixture = Fixture::at("2.10.0");
    let installation = fixture.installation();
    let answer = |version: &str, reply: &str| {
        installation.execute(&AtomicBool::new(false), |args, _| {
            let said = if args == ["--version"] {
                version
            } else {
                reply
            };
            Ok(said.as_bytes().to_vec())
        })
    };
    let line = "tmux-ide v2.10.0\n";
    let ready = r#"{"ok":true,"status":"ready","productVersion":"2.10.0","instanceId":"one","later":{"a":1}}"#;
    answer(line, ready).unwrap();
    for (version, reply) in [
        ("tmux-ide 2.10.0\n", ready),
        (line, ""),
        (line, "The service is ready."),
        (line, &ready.replace("true", "false")),
        (line, &ready.replace("ready", "from_the_future")),
        (line, &ready.replace("ready", "kept-newer")),
        (line, &ready.replace("2.10.0", "2.11.0")),
        (line, &ready.replace("instanceId", "instance")),
    ] {
        assert!(
            matches!(answer(version, reply), Err(LocalSetupError::Response)),
            "{version} {reply}"
        );
    }
}
#[test]
fn a_tool_that_does_not_know_the_command_is_told_from_one_that_fails() {
    for (code, unknown) in [(2, true), (1, false), (3, false)] {
        let fixture = Fixture::new();
        let node = fixture.installation().node;
        fs::write(node, format!("#!/bin/sh\nexit {code}\n")).unwrap();
        match fixture.installation().run(&AtomicBool::new(false)) {
            Err(LocalSetupError::Response) => assert!(unknown, "{code}"),
            Err(LocalSetupError::Process) => assert!(!unknown, "{code}"),
            other => panic!("{code}: {other:?}"),
        }
    }
}
/// A command may use what is left of the run's deadline: a command that takes
/// 15.5 s (a clock that jumps once it started) with 20 s on the run is not cut
/// off, as it was by a 15 s limit of its own. One that takes 20.5 s is stopped
/// at the run's deadline. (The welcome reads a run that stopped before 19.5 s
/// as "stopped before it answered", so a 15 s limit told a timed-out run's
/// user the wrong thing.)
#[test]
fn a_command_may_wait_until_the_runs_own_deadline() {
    let fixture = Fixture::new();
    let installation = fixture.installation();
    fs::write(
        &installation.node,
        b"#!/bin/sh\nsleep 0.2; printf 'tmux-ide v2.9.12\\n'\n",
    )
    .unwrap();
    let installation = fixture.installation();
    let started = Instant::now();
    let run_deadline = started + Duration::from_secs(20);
    // The command starts on the real clock, and every later look finds `by` ms gone.
    let late = |by: u64| {
        let started = std::cell::Cell::new(false);
        move || Instant::now() + Duration::from_millis(if started.replace(true) { by } else { 0 })
    };
    let output = process::run(
        &installation,
        &["--version"],
        &AtomicBool::new(false),
        run_deadline,
        &late(15_500),
    )
    .unwrap();
    assert_eq!(output, b"tmux-ide v2.9.12\n");
    assert!(matches!(
        process::run(
            &installation,
            &["--version"],
            &AtomicBool::new(false),
            run_deadline,
            &late(20_500),
        ),
        Err(LocalSetupError::Stopped)
    ));
}
