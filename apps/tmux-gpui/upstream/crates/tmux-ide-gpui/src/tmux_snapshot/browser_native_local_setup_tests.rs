#![allow(clippy::unwrap_used)]
use super::*;
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
};
fn fixture() -> tempfile::TempDir {
    fixture_at("2.9.12")
}
fn fixture_at(version: &str) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join(".local/share/tmux-ide");
    let release = root.join("releases/install-Test1");
    fs::create_dir_all(release.join("node/bin")).unwrap();
    fs::create_dir_all(release.join("npm/lib/node_modules/tmux-ide/bin")).unwrap();
    fs::write(root.join("installer-v1"), b"1\n").unwrap();
    fs::write(release.join(".installer-release-v1"), b"1\n").unwrap();
    let node = release.join("node/bin/node");
    fs::write(&node,b"#!/bin/sh\nif [ \"$2\" = --version ]; then printf 'tmux-ide v2.9.12\\n'; else printf ran > \"$HOME/ran\"; printf '{\"ok\":true,\"status\":\"ready\",\"productVersion\":\"2.9.12\",\"instanceId\":\"test\"}'; fi\n").unwrap();
    fs::set_permissions(node, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        release.join("npm/lib/node_modules/tmux-ide/bin/cli.js"),
        b"fixture",
    )
    .unwrap();
    fs::write(
        release.join("npm/lib/node_modules/tmux-ide/package.json"),
        format!(r#"{{"name":"tmux-ide","version":"{version}","bin":{{"tmux-ide":"bin/cli.js"}}}}"#),
    )
    .unwrap();
    symlink("releases/install-Test1", root.join("current")).unwrap();
    home
}
fn poll(owner: &Owner) -> (u64, Option<Phase>) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(result) = owner.setup_poll().unwrap() {
            return result;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(5));
    }
}
#[test]
fn offer_is_read_only_and_explicit_setup_runs_in_its_inspected_home() {
    let home = fixture();
    let owner = Owner::new(CatalogSource::Local(home.path().join("record")));
    owner
        .0
        .lock()
        .unwrap()
        .setup
        .start_home(7, home.path().into(), false)
        .unwrap();
    assert!(poll(&owner) == (7, Some(Phase::Available)));
    assert!(!home.path().join("ran").exists());
    owner
        .0
        .lock()
        .unwrap()
        .setup
        .start_home(8, home.path().into(), true)
        .unwrap();
    assert!(poll(&owner) == (8, None));
    assert_eq!(fs::read(home.path().join("ran")).unwrap(), b"ran");
    owner.shutdown().unwrap();
}
#[test]
fn cancel_discards_late_results_and_shutdown_cannot_launch_another_job() {
    let home = fixture();
    let owner = Owner::new(CatalogSource::Local(home.path().join("record")));
    owner
        .0
        .lock()
        .unwrap()
        .setup
        .start_home(1, home.path().into(), false)
        .unwrap();
    let cancelled = owner
        .0
        .lock()
        .unwrap()
        .setup
        .job
        .as_ref()
        .unwrap()
        .cancel
        .clone();
    owner.cancel_setup().unwrap();
    assert!(cancelled.load(Ordering::Acquire));
    assert!(owner.setup_poll().unwrap().is_none());
    owner.shutdown().unwrap();
    assert!(
        !owner
            .setup_start(2, &home.path().join("record"), true)
            .unwrap()
    );
}
#[test]
fn isolated_record_never_resolves_the_personal_installation() {
    let home = fixture();
    let mut gate = Gate::default();
    assert!(
        !gate
            .start(1, &home.path().join("daemon.json"), true)
            .unwrap()
    );
    assert!(gate.job.is_none());
    assert!(!home.path().join("ran").exists());
}
#[test]
fn an_unrecognized_installation_is_reported_apart_from_an_unsupported_version() {
    let offer = |home: &tempfile::TempDir| {
        let owner = Owner::new(CatalogSource::Local(home.path().join("record")));
        let mut owned = owner.0.lock().unwrap();
        owned
            .setup
            .start_home(1, home.path().into(), false)
            .unwrap();
        drop(owned);
        let phase = poll(&owner).1;
        owner.shutdown().unwrap();
        phase
    };
    assert!(offer(&fixture_at("3.0.0")) == Some(Phase::Unsupported));
    let broken = fixture();
    fs::write(
        broken.path().join(".local/share/tmux-ide/installer-v1"),
        b"2\n",
    )
    .unwrap();
    assert!(offer(&broken) == Some(Phase::Unrecognized));
    let dangling = fixture();
    fs::remove_dir_all(
        dangling
            .path()
            .join(".local/share/tmux-ide/releases/install-Test1"),
    )
    .unwrap();
    assert!(offer(&dangling) == Some(Phase::Unrecognized));
    assert!(!broken.path().join("ran").exists());
}

/// Pressing "Set up" with a tool of a later release that answers in another
/// way says that the two don't match, not that the service didn't start.
#[test]
fn a_tool_that_answers_differently_does_not_match_the_app() {
    let run = |script: &str| {
        let home = fixture_at("2.10.0");
        let release = home
            .path()
            .join(".local/share/tmux-ide/releases/install-Test1");
        fs::write(release.join("node/bin/node"), script).unwrap();
        let owner = Owner::new(CatalogSource::Local(home.path().join("record")));
        let mut owned = owner.0.lock().unwrap();
        owned.setup.start_home(1, home.path().into(), true).unwrap();
        drop(owned);
        let phase = poll(&owner).1;
        owner.shutdown().unwrap();
        phase
    };
    let reply = |reply: &str| {
        run(&format!(
            "#!/bin/sh\nif [ \"$2\" = --version ]; then echo 'tmux-ide v2.10.0'; else echo '{reply}'; fi\n"
        ))
    };
    let ready = r#"{"ok":true,"status":"ready","productVersion":"2.10.0","instanceId":"test"}"#;
    assert!(reply(ready).is_none());
    assert!(reply("Ready.") == Some(Phase::Unsupported));
    assert!(reply(&ready.replace("ready", "later")) == Some(Phase::Unsupported));
    assert!(run("#!/bin/sh\nexit 2\n") == Some(Phase::Unsupported));
    assert!(run("#!/bin/sh\nexit 1\n") == Some(Phase::Failed));
}

/// #1081: the setup guide says "Checking…" while the installation is
/// inspected, then what was found.
#[test]
fn a_running_check_of_the_installation_is_published() {
    use super::super::reconnect::tests::{fixture as window, last_catalog};
    use crate::tmux_snapshot::welcome::{Stage as Shown, stage};
    let home = fixture();
    let (mut local, events) = window();
    local.active = None;
    local.state.selected_session = None;
    local.state.selected_pane = None;
    local.sources.0.lock().unwrap().setup.home = Some(home.path().into());
    local
        .stage_failed(
            Stage::Servers,
            &herdr_client::tmux_daemon::Error::OwnerExited,
        )
        .unwrap();
    assert_eq!(stage(&last_catalog(&events), true), Shown::Waiting);
    let deadline = Instant::now() + Duration::from_secs(5);
    while local.state.local_setup.is_none() {
        assert!(Instant::now() < deadline);
        local.setup_tick().unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(
        stage(&last_catalog(&events), true),
        Shown::Setup(Phase::Available)
    );
}
/// A stopped Home that offers setup of the tool in `home`.
fn offered(home: &tempfile::TempDir) -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = super::super::reconnect::tests::fixture();
    local.active = None;
    local.state.selected_session = None;
    local.state.selected_pane = None;
    local.sources.0.lock().unwrap().setup.home = Some(home.path().into());
    local
        .stage_failed(
            Stage::Servers,
            &herdr_client::tmux_daemon::Error::OwnerExited,
        )
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while local.state.local_setup.is_none() {
        assert!(Instant::now() < deadline);
        local.setup_tick().unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(phase(&events), Some(Phase::Available));
    (local, events)
}
/// What the last publication says of setup; there must be one.
fn phase(events: &mpsc::Receiver<Incoming>) -> Option<Phase> {
    super::super::reconnect::tests::last_catalog(events)
        .local_setup
        .map(|setup| setup.phase)
}
fn click(local: &mut Local) {
    let request = local.state.request;
    local.command(Command::LocalSetup { request }).unwrap();
}
/// #1220: the click was dropped without a word while Home looked for the
/// daemon, and the button stayed on "Setting up…".
#[test]
fn a_click_during_homes_quiet_search_starts_setup() {
    let home = fixture();
    let (mut local, events) = offered(&home);
    assert!(local.home.quiet.due_now());
    local.quiet_tick().unwrap();
    assert!(local.home.quiet.probing() && matches!(local.stage, Some(Stage::Servers)));
    click(&mut local);
    assert_eq!(phase(&events), Some(Phase::Running));
    // The search ends as it does without a daemon, and setup goes on.
    local.stage = None;
    local
        .quiet_failed(&herdr_client::tmux_daemon::Error::OwnerExited)
        .unwrap();
    assert_eq!(
        local.state.local_setup.as_ref().map(|s| s.phase),
        Some(Phase::Running)
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while local.state.home_phase != HomePhase::Loading {
        assert!(Instant::now() < deadline);
        local.setup_tick().unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(fs::read(home.path().join("ran")).unwrap(), b"ran");
}
#[test]
fn a_click_during_the_first_reads_starts_setup() {
    for stage in [
        Stage::Preferences { change: None },
        Stage::Machines { change: None },
    ] {
        let home = fixture();
        let (mut local, events) = offered(&home);
        local.stage = Some(stage);
        click(&mut local);
        assert_eq!(phase(&events), Some(Phase::Running));
    }
}
/// The window shows "Setting up…" once it has sent the click, so a refused one
/// is answered with the offer again.
#[test]
fn a_refused_click_brings_the_offer_back() {
    let home = fixture();
    let (mut local, events) = offered(&home);
    local.stage = Some(Stage::AddMachine {
        target: "box".into(),
    });
    click(&mut local);
    assert_eq!(phase(&events), Some(Phase::Available));
    assert!(!local.sources.setup_running().unwrap());
    // A check of the installation still runs: the click can't start setup.
    local.stage = None;
    local.offer_local_setup().unwrap();
    while events.try_recv().is_ok() {}
    click(&mut local);
    assert_eq!(phase(&events), Some(Phase::Available));
    assert!(!home.path().join("ran").exists());
}
/// A click of an earlier view says nothing about this one.
#[test]
fn a_click_for_an_earlier_request_changes_nothing() {
    let home = fixture();
    let (mut local, events) = offered(&home);
    let request = local.state.request - 1;
    local.command(Command::LocalSetup { request }).unwrap();
    assert!(events.try_recv().is_err());
    assert!(!local.sources.setup_running().unwrap());
}
