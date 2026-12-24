//! #935: a machine that refuses the SSH sign-in, or whose host key ssh can't
//! confirm, is not tried again until a person asks.
#![allow(clippy::unwrap_used)]
use super::reconnect::tests::{always::stopped_saved_machine, fixture};
use super::*;
use crate::tmux_snapshot::connection::{Act, network_watch};
use herdr_client::tmux_daemon::Error as DaemonError;
use herdr_client::tmux_ssh::{DiscoveryError, Said, TransportError};

fn refused(said: &str) -> DaemonError {
    let said = Said::from_stderr(said.as_bytes());
    let error = if said.line().is_some_and(|line| line.starts_with("Host key")) {
        DiscoveryError::HostKey(said)
    } else {
        DiscoveryError::Authentication(said)
    };
    DaemonError::Remote(Box::new(TransportError::Discovery(error)))
}
const LOCKED: &str = "sign_and_send_pubkey: signing failed for ED25519 \"/k\" from agent: agent refused operation\nPermission denied (publickey).";
const HOST_KEY: &str = "Host key verification failed.";
const REFUSED: [&str; 3] = ["Permission denied (publickey).", LOCKED, HOST_KEY];
/// A wake, then a return to the app after a while: each allows one try.
const EVENTS: [fn(); 2] = [network_watch::simulate_wake, network_watch::simulate_return];

#[test]
fn a_refused_sign_in_or_host_key_stops_a_sessions_reconnect_until_retry() {
    for said in REFUSED {
        let (mut local, _events) = fixture();
        local.reconnect_start().unwrap();
        local.recovery.as_mut().unwrap().make_due();
        local.reconnect_tick().unwrap();
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        assert!(
            !local.recovery.as_ref().is_some_and(|r| r.waiting()),
            "{said}: another try is scheduled"
        );
        assert!(local.stage.is_none(), "{said}");
        // Time and a window that comes to the front change nothing.
        local.reconnect_tick().unwrap();
        for active in [false, true] {
            let revision = local.presence_revision + 1;
            local
                .command(Command::Presence { active, revision })
                .unwrap();
        }
        local.reconnect_tick().unwrap();
        assert!(local.stage.is_none(), "{said}: tried again by itself");
        // The person's Retry does.
        let request = local.state.request;
        local.command(Command::RetryReconnect { request }).unwrap();
        local.reconnect_tick().unwrap();
        assert!(local.stage.is_some(), "{said}: Retry did nothing");
    }
}
#[test]
fn a_home_that_ssh_refused_is_not_loaded_again_by_itself() {
    for said in REFUSED {
        let (mut local, _events) = fixture();
        local.active = None;
        local.state.surface = Surface::Home;
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        assert!(local.home.quiet.wait(Instant::now()).is_none(), "{said}");
        assert!(local.state.status.ends_with("then retry."), "{said}");
        // A quiet try that finds it out stops the same way.
        local.unavailable_retrying("away").unwrap();
        local.quiet_failed(&refused(said)).unwrap();
        assert!(local.home.quiet.wait(Instant::now()).is_none(), "{said}");
        assert!(local.state.status.ends_with("then retry."), "{said}");
        // So does a live Home that lost its machine.
        local.state.home_phase = HomePhase::Live;
        local.home_catalog_failed(refused(said)).unwrap();
        assert!(!local.home.active(), "{said}: Home is still retrying");
        assert!(local.home.fault().is_some(), "{said}");
    }
}
/// Many windows that lost one machine together must not try it together.
#[test]
fn the_waits_of_a_reconnect_are_spread_and_stay_under_their_ceiling() {
    for (attempts, ceiling) in [(1, 250), (2, 500), (3, 1_000), (7, 16_000), (30, 30_000)] {
        let waits: Vec<_> = (0..64)
            .map(|_| reconnect::Recovery::remote_wait(attempts).as_millis())
            .collect();
        assert!(
            waits.iter().all(|w| (ceiling / 2..=ceiling).contains(w)),
            "after {attempts} tries: {waits:?}"
        );
        assert!(waits.iter().any(|w| *w != waits[0]), "no jitter: {waits:?}");
    }
}

#[test]
fn the_words_are_plain_and_say_what_to_do() {
    for words in [blocked::SIGN_IN, blocked::AGENT_LOCKED, blocked::HOST_KEY] {
        assert_eq!(crate::tmux_snapshot::connection::jargon(words), None);
        assert!(words.ends_with("then retry."));
    }
    // What was refused, by whom, and what Tmux IDE can't do.
    assert!(blocked::SIGN_IN.contains("can't enter a password"));
    assert!(!blocked::AGENT_LOCKED.contains("This machine refused"));
}
/// A saved machine of its own name, selected on a live Home.
fn selected_machine() -> (Local, mpsc::Receiver<Incoming>, CatalogSource) {
    let (mut local, events) = stopped_saved_machine();
    let name = format!("machine-{}.invalid", uuid::Uuid::new_v4().simple());
    let target = herdr_client::tmux_ssh::SshTarget::parse(&name).unwrap();
    let source = CatalogSource::remote(target, None);
    local.sources = NativeOwner::new(source.clone());
    (local, events, source)
}
/// #937, review of 9d30f1c16: a different machine answered under this name.
/// Only a person who asks again after Home said so gets it.
#[test]
fn a_different_machine_is_taken_only_when_a_person_asks_again() {
    let (mut local, _events, source) = selected_machine();
    let request = local.state.request;
    source.refuse_machine_fixture();
    for active in [false, true] {
        let revision = local.presence_revision + 1;
        local
            .command(Command::Presence { active, revision })
            .unwrap();
    }
    local
        .command(Command::Home {
            request: request + 1,
        })
        .unwrap();
    assert!(source.machine_refused(), "taken without a person's word");
    let request = request + 2;
    local.command(Command::Refresh { request }).unwrap();
    assert!(!source.machine_refused(), "Refresh did not take it");
    source.refuse_machine_fixture();
    local.command(Command::RetryReconnect { request }).unwrap();
    assert!(!source.machine_refused(), "Retry did not take it");
}
#[test]
fn a_live_home_whose_machine_became_another_stops_and_says_so() {
    let (mut local, _events, _) = selected_machine();
    local.state.home_phase = HomePhase::Live;
    let error = DaemonError::Remote(Box::new(TransportError::Discovery(
        DiscoveryError::Descriptor(herdr_client::tmux_ssh::Error::Environment),
    )));
    local.home_catalog_failed(error).unwrap();
    assert!(!local.home.active(), "Home tries the other machine again");
    assert_eq!(
        home_recovery::act(local.home.fault(), &local.state),
        Some(Act::SshIdentity)
    );
}
/// Fails the try that is under way; `true` when one was.
fn fails(local: &mut Local, said: &str) -> bool {
    let Some(stage) = local.stage.take() else {
        return false;
    };
    if local.home.quiet.probing() {
        local.quiet_failed(&refused(said)).unwrap();
    } else if local.home.active() {
        local.home_catalog_failed(refused(said)).unwrap();
    } else {
        local.stage_failed(stage, &refused(said)).unwrap();
    }
    true
}
fn tick(local: &mut Local) {
    local.sign_in_tick().unwrap();
    local.reconnect_tick().unwrap();
    local.home_recovery_tick().unwrap();
    local.quiet_tick().unwrap();
}
/// The owner's rule: after a wake, a network change or a return to the app, a
/// refused sign-in is tried exactly once, wherever it stopped. A host key
/// waits for the person.
#[test]
fn each_wake_and_return_tries_a_refused_sign_in_once_and_a_host_key_never() {
    type Stopped = fn(&str) -> (Local, mpsc::Receiver<Incoming>);
    let session: Stopped = |said| {
        let (mut local, events) = fixture();
        local.reconnect_start().unwrap();
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        (local, events)
    };
    let home: Stopped = |said| {
        let (mut local, events) = stopped_saved_machine();
        local.stage_failed(Stage::Servers, &refused(said)).unwrap();
        (local, events)
    };
    let live: Stopped = |said| {
        let (mut local, events) = stopped_saved_machine();
        local.state.home_phase = HomePhase::Live;
        local.home_catalog_failed(refused(said)).unwrap();
        (local, events)
    };
    for (place, stopped) in [("session", session), ("home", home), ("live", live)] {
        for said in REFUSED {
            let (mut local, _events) = stopped(said);
            let expected = said != HOST_KEY;
            assert_eq!(local.sign_in_wait().is_some(), expected, "{place}: {said}");
            tick(&mut local);
            assert!(!fails(&mut local, said), "{place}: {said}: tried at once");
            for event in EVENTS {
                event();
                tick(&mut local);
                assert_eq!(fails(&mut local, said), expected, "{place}: {said}");
                for _ in 0..3 {
                    tick(&mut local);
                    assert!(!fails(&mut local, said), "{place}: {said}: a second try");
                }
                assert_eq!(local.sign_in_wait().is_some(), expected);
            }
        }
    }
}
/// A try that finds the network still down is an ordinary failed connection.
#[test]
fn a_try_after_a_wake_that_cannot_reach_the_machine_keeps_trying() {
    let (mut local, _events) = stopped_saved_machine();
    local
        .stage_failed(Stage::Servers, &refused(REFUSED[0]))
        .unwrap();
    network_watch::simulate_wake();
    tick(&mut local);
    assert!(local.stage.take().is_some());
    let away = DaemonError::Remote(Box::new(TransportError::Discovery(
        DiscoveryError::Unreachable(Said::default()),
    )));
    local.quiet_failed(&away).unwrap();
    assert!(local.home.quiet.wait(Instant::now()).is_some());
    assert_ne!(
        local.state.status,
        blocked::SIGN_IN,
        "it still says refused"
    );
}
/// #935: refused while a session opens, the window parks as it does later.
#[test]
fn a_session_refused_while_it_opens_waits_for_retry() {
    for said in REFUSED {
        for issue in [false, true] {
            let (mut local, _events) = fixture();
            local.active = None;
            local.state.surface = Surface::Workspace;
            let target = Target {
                scope: ServerScope {
                    server_id: "server".into(),
                    generation: "generation".into(),
                },
                live: "$1".into(),
            };
            let stage = if issue {
                Stage::Issue {
                    target,
                    workspace: "work".into(),
                    panes: vec!["%2".into()],
                    selected: "%2".into(),
                    window: None,
                    retry_asked_by_person: false,
                }
            } else {
                Stage::Open {
                    target,
                    preferred: None,
                }
            };
            local.stage_failed(stage, &refused(said)).unwrap();
            let recovery = local.recovery.as_ref().unwrap();
            assert!(!recovery.waiting(), "{said}: another try is scheduled");
            assert_eq!(Some(local.state.status.as_str()), recovery.parked);
            let request = local.state.request;
            local.command(Command::RetryReconnect { request }).unwrap();
            assert!(local.recovery.as_ref().unwrap().waiting());
        }
    }
}
/// The buttons themselves: what each click sends lets ssh start again. The
/// review of 9d30f1c16 found every test green without that.
#[gpui::test]
fn every_retry_button_lets_a_blocked_machine_connect_again(cx: &mut gpui::TestAppContext) {
    use crate::tmux_snapshot::fit_test_support::fixture_view;
    let token = "22222222-2222-4222-8222-222222222222";
    let fleet = serde_json::from_value(serde_json::json!({
        "groups": [{"id": "spark", "label": "spark", "state": "disconnected",
            "conflict": false, "omittedSessions": 0, "sessions": [], "retry": token,
            "diagnostic": {"phase": "needs-attention", "failure": "ssh-authentication"}}],
        "omittedGroups": 0,
        "preferences": {"revision": 1, "phase": "ready", "error": null}
    }))
    .unwrap();
    let home = State {
        request: 7,
        surface: Surface::Home,
        home_phase: HomePhase::Unavailable,
        act: Some(Act::SshSignIn),
        status: blocked::SIGN_IN.into(),
        ..State::default()
    };
    let background = State {
        act: None,
        home_phase: HomePhase::Live,
        fleet: Some(fleet),
        ..home.clone()
    };
    let session = State {
        surface: Surface::Workspace,
        home_phase: HomePhase::Live,
        input_ready: true,
        reconnect_attempt: Some(3),
        panes: vec![
            serde_json::from_value(serde_json::json!({
                "id": "pane-a", "label": "editor", "windowId": "window-1", "paneCount": null,
                "windowLabel": "editor"
            }))
            .unwrap(),
        ],
        ..home.clone()
    };
    for (place, button, state) in [
        ("Home", "home-act-action", home),
        ("a background machine", "home-act-action", background),
        ("a session", "tmux-reconnect-retry", session),
    ] {
        let name = format!("machine-{}.invalid", uuid::Uuid::new_v4().simple());
        let denied = Said::from_stderr(REFUSED[0].as_bytes());
        herdr_client::tmux_daemon::park_machine_fixture(
            &name,
            TransportError::Discovery(DiscoveryError::Authentication(denied)),
        );
        let (sender, receiver) = mpsc::sync_channel(64);
        let (_, cx) = cx.add_window_view(|window, cx| fixture_view(window, cx, sender, 7, state));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        while receiver.try_recv().is_ok() {}
        let bounds = cx.debug_bounds(button).unwrap();
        cx.simulate_click(bounds.center(), gpui::Modifiers::none());
        let sent: Vec<_> = receiver.try_iter().collect();
        assert!(!sent.is_empty(), "{place}: the click sent nothing");
        let (mut local, _events) = stopped_saved_machine();
        for command in sent {
            local.command(command).unwrap();
        }
        assert!(
            !herdr_client::tmux_daemon::machine_parked(&name),
            "{place}: Retry left the machine blocked"
        );
    }
}
