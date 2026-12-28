//! #1041: a session with more windows or panes than the daemon opens ends on
//! Home with one notice, on every way in, and only the user opens it again.
use super::*;
use herdr_client::tmux_daemon::InventoryWindow;

/// `count` windows of one pane each, the first one active.
fn single(count: usize) -> Vec<InventoryWindow> {
    (0..count)
        .map(|i| InventoryWindow {
            id: format!("window.w{i}"),
            active: i == 0,
            panes: vec![format!("pane.p{i}")],
        })
        .collect()
}
/// The user's open of `SMALL`, up to the request that goes to the daemon.
fn asked(local: &mut Local, request: u64) -> Stage {
    local.open(request, key(local, SMALL), None).unwrap();
    let Some(stage @ Stage::Open { .. }) = local.stage.take() else {
        panic!("the open must reach the daemon");
    };
    stage
}
fn answered(local: &mut Local, stage: Stage, windows: usize) {
    let answer = CatalogResult::Opened {
        workspace_name: "fixture".into(),
        panes: panes(windows),
        windows: Some(single(windows)),
    };
    local.completed(stage, answer).unwrap();
}
/// Home reloads, nothing retries, and the notice says all of `words`.
fn assert_stopped(local: &Local, request: u64, words: &[&str]) {
    assert_eq!(local.state.surface, Surface::Home);
    assert_ne!(local.state.home_phase, HomePhase::Unavailable);
    assert_eq!(local.state.request, request);
    assert!(matches!(local.stage, Some(Stage::Servers)));
    assert!(local.recovery.is_none(), "nothing may retry the open");
    let notice = local.state.home_notice.as_deref().unwrap();
    for part in words {
        assert!(notice.contains(part), "{part} is not in: {notice}");
    }
}
fn reloaded(local: &mut Local, events: &mpsc::Receiver<Incoming>, panes: u32, version: &str) {
    let reload = local.stage.take().unwrap();
    let mut snapshot = catalog(panes);
    snapshot.service_version = Some(version.into());
    local
        .completed(reload, CatalogResult::FleetCatalog(snapshot))
        .unwrap();
    local.stage = None;
    drain(events);
}

#[test]
fn an_old_daemon_opens_24_windows_and_a_25th_ends_on_home() {
    // No version, or one without the three numbers, is taken for an old daemon.
    for version in [
        None,
        Some("2.9.32"),
        Some("2.9.26"),
        Some("2.9.32+abc"),
        Some("2.9.32-beta.40"),
        Some("dev"),
        Some("2.9"),
        Some("2.9.33.1"),
        Some("2.9.x-33"),
    ] {
        let (mut local, events) = loaded(3);
        local.service_version = version.map(Into::into);
        let stage = asked(&mut local, 4);
        answered(&mut local, stage, 24);
        assert!(matches!(local.stage, Some(Stage::Issue { .. })));

        drain(&events);
        let (mut again, events) = loaded(3);
        again.service_version = version.map(Into::into);
        let stage = asked(&mut again, 5);
        answered(&mut again, stage, 25);
        drain(&events);
        assert_stopped(
            &again,
            5,
            &[
                "“small” has 25 windows.",
                "up to 24. Update tmux-ide, close windows until it has 24 or fewer",
                "or attach to it with tmux in Terminal.",
            ],
        );
    }
}

#[test]
fn a_new_daemon_opens_more_than_24_windows_one_at_a_time() {
    // What follows the three numbers does not count.
    for version in [
        "2.9.33",
        "2.10.0",
        "3.0.0",
        "2.9.33-dev",
        "2.9.34-beta.1",
        "3.0.0-next.0",
        "2.9.33+abc",
        "2.9.33-rc.1+abc.2",
    ] {
        let (mut local, _events) = loaded(3);
        local.service_version = Some(version.into());
        let stage = asked(&mut local, 4);
        answered(&mut local, stage, 256);
        let Some(Stage::Issue { window, panes, .. }) = &local.stage else {
            panic!("{version} must open 256 windows");
        };
        assert_eq!(window.as_deref(), Some("window.w0"));
        assert_eq!(panes, &["pane.p0"]);
        assert!(local.state.home_notice.is_none());
    }
}

/// 413 is the daemon's word for it, whatever this app last read.
#[test]
fn a_session_the_daemon_finds_too_large_ends_on_home() {
    for (listed, words) in [
        (
            300,
            "“small” has 300 panes. Tmux IDE opens sessions with up to 256.",
        ),
        (200, "“small” has more than 256 panes. Tmux IDE opens"),
    ] {
        let (mut local, events) = loaded(3);
        for choice in &mut local.state.sessions {
            choice.pane_count = Some(listed);
            choice.largest_window = Some(4);
        }
        let stage = asked(&mut local, 6);
        local
            .stage_failed(stage, &DaemonError::RequestStatus(413))
            .unwrap();
        drain(&events);
        assert_stopped(&local, 6, &[words, "Close panes until it has 256 or fewer"]);
    }
}

/// The daemon says in a header that a session shares windows with another.
#[test]
fn a_session_that_shares_windows_ends_on_home() {
    let (mut local, events) = loaded(3);
    let stage = asked(&mut local, 6);
    local
        .stage_failed(stage, &DaemonError::SharesWindows)
        .unwrap();
    drain(&events);
    assert_stopped(
        &local,
        6,
        &[
            "“small” shares windows with another tmux session. Tmux IDE can't show a session \
           like that yet. Attach to it with tmux in Terminal.",
        ],
    );
    // The user may ask again, and gets in once the sharing has ended.
    reloaded(&mut local, &events, 3, "2.9.33");
    let stage = asked(&mut local, 7);
    assert!(local.state.home_notice.is_none(), "a new try clears it");
    answered(&mut local, stage, 2);
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));

    // It never was on screen: the recovery of an opening that first could
    // not reach the daemon ends at once as well.
    let (mut local, events) = loaded(3);
    let stage = asked(&mut local, 8);
    let Stage::Open { target, .. } = &stage else {
        unreachable!()
    };
    local
        .reconnect_opening(target.clone(), None, reconnect::Failure::Unreachable)
        .unwrap();
    assert!(local.recovery.as_ref().unwrap().waiting());
    local
        .stage_failed(stage, &DaemonError::SharesWindows)
        .unwrap();
    drain(&events);
    assert_stopped(&local, 8, &["shares windows"]);
}

/// Panes that are only not ready yet get a 503: the app keeps trying.
#[test]
fn panes_that_are_not_ready_are_asked_for_again() {
    let (mut local, _events) = loaded(3);
    let stage = asked(&mut local, 6);
    local
        .stage_failed(stage, &DaemonError::RequestStatus(503))
        .unwrap();
    assert!(local.recovery.is_some());
    assert!(local.state.home_notice.is_none());
}

/// A 2.9.32 daemon answers 400 or 503 for the same session, every time. Any
/// other error has its own reason, however large the session is.
#[test]
fn an_older_daemons_refusal_counts_only_for_a_session_known_to_be_too_large() {
    for (status, too_large) in [(400, true), (503, true), (401, false), (500, false)] {
        for (listed, stops) in [(256, false), (257, too_large)] {
            let (mut local, events) = loaded(3);
            for choice in &mut local.state.sessions {
                choice.pane_count = Some(listed);
                choice.largest_window = Some(4);
            }
            let stage = asked(&mut local, 6);
            local
                .stage_failed(stage, &DaemonError::RequestStatus(status))
                .unwrap();
            drain(&events);
            if stops {
                assert_stopped(&local, 6, &["“small” has 257 panes."]);
            } else {
                assert!(local.recovery.is_some(), "any other refusal is retried");
                assert!(local.state.home_notice.is_none());
            }
        }
    }
}

/// The same refusal, when the panes would fit but an old daemon's windows do
/// not: 120 windows get a 503 from 2.9.32, each time. No other status has to do
/// with windows, and says why itself: 401 is a credential, 400 is this app's
/// own request.
#[test]
fn an_older_daemons_refusal_counts_the_windows_the_catalog_lists() {
    for (version, windows, status, stops) in [
        ("2.9.32", 25, 503, true),
        ("2.9.32", 24, 503, false),
        ("2.9.33", 25, 503, false),
        ("2.9.32", 25, 400, false),
        ("2.9.32", 25, 401, false),
        ("2.9.32", 25, 403, false),
        ("2.9.32", 25, 404, false),
        ("2.9.32", 25, 500, false),
    ] {
        let (mut local, events) = loaded(3);
        local.service_version = Some(version.into());
        let stage = asked(&mut local, 6);
        let fleet = local.state.fleet.as_mut().unwrap();
        for session in &mut fleet.groups[0].sessions {
            session.window_count = Some(windows);
        }
        local
            .stage_failed(stage, &DaemonError::RequestStatus(status))
            .unwrap();
        drain(&events);
        if stops {
            assert_stopped(&local, 6, &["“small” has 25 windows."]);
        } else {
            assert!(local.state.home_notice.is_none(), "{version} {status}");
            let (mut plain, _events) = loaded(3);
            let stage = asked(&mut plain, 6);
            plain
                .stage_failed(stage, &DaemonError::RequestStatus(status))
                .unwrap();
            assert_eq!(local.state.surface, plain.state.surface, "{status}");
            assert_eq!(local.state.status, plain.state.status, "{status}");
            assert_eq!(local.recovery.is_some(), plain.recovery.is_some());
        }
    }
}

#[test]
fn a_reconnect_and_an_agent_open_end_the_same_way() {
    let (mut local, events) = loaded(3);
    let stage = asked(&mut local, 7);
    let Stage::Open { target, .. } = &stage else {
        unreachable!()
    };
    let target = target.clone();
    local.recovery = Some(reconnect::Recovery::of(target.clone()));
    local
        .stage_failed(stage, &DaemonError::RequestStatus(413))
        .unwrap();
    drain(&events);
    assert_stopped(&local, 7, &["more than 256 panes"]);

    let (mut local, events) = loaded(3);
    let stage = asked(&mut local, 8);
    local.recovery = Some(reconnect::Recovery::of(target));
    answered(&mut local, stage, 25);
    drain(&events);
    assert_stopped(&local, 8, &["25 windows"]);

    let (mut local, events) = loaded(3);
    let Stage::Open { target, .. } = asked(&mut local, 9) else {
        unreachable!()
    };
    let selection = Box::new(selection(&local, &target));
    let stage = Stage::AgentOpen { target, selection };
    local
        .stage_failed(stage, &DaemonError::RequestStatus(413))
        .unwrap();
    drain(&events);
    assert_stopped(&local, 9, &["more than 256 panes"]);
}

#[test]
fn the_user_can_open_it_again_and_it_opens_once_windows_are_closed() {
    let (mut local, events) = loaded(3);
    let stage = asked(&mut local, 4);
    answered(&mut local, stage, 25);
    // The user asks again: one more try, one more notice.
    reloaded(&mut local, &events, 3, "2.9.32");
    assert!(
        local.state.home_notice.is_some(),
        "the reload keeps the notice"
    );
    let stage = asked(&mut local, 5);
    assert!(local.state.home_notice.is_none(), "a new try clears it");
    answered(&mut local, stage, 25);
    drain(&events);
    assert_stopped(&local, 5, &["25 windows"]);
    // A window was closed.
    reloaded(&mut local, &events, 3, "2.9.32");
    let stage = asked(&mut local, 6);
    answered(&mut local, stage, 24);
    assert!(matches!(local.stage, Some(Stage::Issue { .. })));
    assert!(local.state.home_notice.is_none());
}

#[test]
fn a_remote_notice_names_the_machine_to_update() {
    let (mut local, _events) = loaded(3);
    let stage = asked(&mut local, 4);
    local.machine_id = uuid::Uuid::new_v4().to_string();
    local.machine_label = "build-mac".into();
    answered(&mut local, stage, 31);
    assert_stopped(
        &local,
        4,
        &[
            "31 windows",
            "Update tmux-ide on build-mac, close",
            "with tmux in a terminal on build-mac.",
        ],
    );
}

/// The app's limits must equal the ones the daemon enforces.
#[test]
fn the_session_limit_matches_the_contract() {
    let contract =
        include_str!("../../../../../../../packages/contracts/src/terminal-runtime-inventory.ts");
    assert!(contract.contains("export const TERMINAL_RUNTIME_INVENTORY_MAX_PANES = 256;"));
}
