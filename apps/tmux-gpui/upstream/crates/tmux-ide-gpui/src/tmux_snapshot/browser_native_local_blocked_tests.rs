//! #935: a machine that refuses the SSH sign-in, or whose host key ssh can't
//! confirm, is not tried again until a person asks.
#![allow(clippy::unwrap_used)]
use super::reconnect::tests::{always::stopped_saved_machine, fixture};
use super::*;
use crate::tmux_snapshot::connection::{Act, network_watch};
use herdr_client::tmux_daemon::Error as DaemonError;
use herdr_client::tmux_ssh::{DiscoveryError, Said, TransportError};

fn refused(said: &str) -> DaemonError {
    if said == CHANGING {
        return DaemonError::Remote(Box::new(TransportError::Discovery(
            DiscoveryError::Unsettled,
        )));
    }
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
/// ssh said nothing itself: its config leads somewhere else each time (#937).
const CHANGING: &str = "changing answers";
const REFUSED: [&str; 4] = ["Permission denied (publickey).", LOCKED, HOST_KEY, CHANGING];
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
/// Home's card says why, and has a Retry.
fn assert_blocked_card(local: &Local, said: &str) {
    let mut state = local.state.clone();
    state.act = home_recovery::act(local.home.fault(), &state);
    let card = crate::tmux_snapshot::connection::card(&state, true).unwrap();
    assert_eq!(card.slot, crate::tmux_snapshot::connection::BLOCKED);
    assert_eq!(card.action, Some("Retry"), "{said}");
    assert!(card.detail.ends_with("then retry."), "{said}");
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
        assert_blocked_card(&local, said);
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
        assert_blocked_card(&local, said);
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
    for words in [
        blocked::SIGN_IN,
        blocked::AGENT_LOCKED,
        blocked::HOST_KEY,
        blocked::UNSETTLED,
    ] {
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
const FIRST: &str = "one";
const OTHER: &str = "another";
/// The other machine answers, which Home then says.
fn told(local: &mut Local, source: &CatalogSource, environment: &str) {
    assert!(!source.machine_answers_fixture(environment));
    let error = DaemonError::Remote(Box::new(TransportError::Discovery(
        DiscoveryError::OtherMachine(Some(environment.into())),
    )));
    local.stage = None;
    local.state.home_phase = HomePhase::Live;
    local.home_catalog_failed(error).unwrap();
}
/// Round 2 of the review (#937): a different machine answered under this name.
/// Nothing but "Use this machine" takes it, whoever asks and however often.
#[test]
fn no_refresh_retry_or_return_takes_a_different_machine() {
    let (mut local, _events, source) = selected_machine();
    assert!(source.machine_answers_fixture(FIRST));
    let taken = |what: &str| {
        assert_eq!(source.proven_machine().as_deref(), Some(FIRST), "{what}");
    };
    // It answers while Home is live: nobody has read anything yet.
    assert!(!source.machine_answers_fixture(OTHER));
    local.command(Command::Refresh { request: 0 }).unwrap();
    taken("by a refresh that was dropped");
    let mut request = local.state.request;
    for told_first in [false, true] {
        if told_first {
            told(&mut local, &source, OTHER);
        }
        for active in [false, true] {
            let revision = local.presence_revision + 1;
            local
                .command(Command::Presence { active, revision })
                .unwrap();
        }
        network_watch::simulate_wake();
        tick(&mut local);
        taken("by a wake");
        request += 1;
        local.command(Command::Home { request }).unwrap();
        local.command(Command::RetryReconnect { request }).unwrap();
        taken("by Home or Retry");
        request += 1;
        local.command(Command::Refresh { request }).unwrap();
        taken("by a refresh");
    }
    // A window opened now starts from the machine before, and stays there too.
    let target = source.ssh_target().unwrap();
    let target = herdr_client::tmux_ssh::SshTarget::parse(target).unwrap();
    let window = CatalogSource::remote(target, None);
    let (mut second, _events, _) = selected_machine();
    second.sources = NativeOwner::new(window.clone());
    let request = second.state.request + 1;
    second.command(Command::Refresh { request }).unwrap();
    assert_eq!(window.proven_machine().as_deref(), Some(FIRST));
}
/// The button takes the machine its text was about and no other: neither one
/// that answers later nor another saved machine's.
#[test]
fn use_this_machine_takes_exactly_the_one_the_message_was_about() {
    let (mut local, _events, source) = selected_machine();
    local.machine_label = "Spark".into();
    assert!(source.machine_answers_fixture(FIRST));
    told(&mut local, &source, OTHER);
    let read = local.state.other_machine.clone().unwrap();
    assert_eq!((&*read.label, &*read.environment), ("Spark", OTHER));
    let choose = |local: &mut Local, machine: &str, environment: &str| {
        let request = local.state.request + 1;
        local
            .command(Command::UseMachine {
                request,
                machine: machine.into(),
                environment: environment.into(),
            })
            .unwrap();
    };
    local
        .command(Command::UseMachine {
            request: local.state.request,
            machine: read.machine.clone(),
            environment: OTHER.into(),
        })
        .unwrap();
    assert_eq!(source.proven_machine().as_deref(), Some(FIRST), "stale");
    choose(&mut local, "somewhere-else", OTHER);
    assert_eq!(source.proven_machine().as_deref(), Some(FIRST));
    // Yet another machine answered meanwhile: it has a message of its own.
    told(&mut local, &source, "third");
    choose(&mut local, &read.machine, OTHER);
    assert_eq!(source.proven_machine().as_deref(), Some(FIRST));
    let request = local.state.request;
    choose(&mut local, &read.machine, "third");
    assert_eq!(source.proven_machine().as_deref(), Some("third"));
    assert_eq!(local.state.request, request + 1, "Home did not look again");
    assert!(
        !source.machine_answers_fixture(OTHER),
        "any machine will do"
    );
}
#[test]
fn a_live_home_whose_machine_became_another_stops_and_says_which() {
    let (mut local, _events, source) = selected_machine();
    local.machine_label = "Spark".into();
    assert!(source.machine_answers_fixture(FIRST));
    told(&mut local, &source, OTHER);
    assert!(!local.home.active(), "Home tries the other machine again");
    let mut state = local.state.clone();
    state.act = home_recovery::act(local.home.fault(), &state);
    assert_eq!(state.act, Some(Act::SshIdentity));
    let card = crate::tmux_snapshot::connection::card(&state, true).unwrap();
    assert!(card.detail.contains("“Spark”"), "{}", card.detail);
    assert!(card.detail.contains("may be a different computer"));
    assert_eq!(crate::tmux_snapshot::connection::jargon(&card.detail), None);
    // The next answer ends the offer with the message.
    local.home_recovered();
    assert_eq!(local.state.other_machine, None);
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
/// Round 2 of the review: a try the app makes by itself may not open the panes
/// the daemon holds; only a person's Retry does.
#[test]
fn a_try_after_a_wake_is_not_a_persons() {
    for by_person in [false, true] {
        let (mut local, _events) = fixture();
        local.reconnect_start().unwrap();
        let failed = refused(REFUSED[0]);
        local.stage_failed(Stage::Servers, &failed).unwrap();
        assert!(!local.recovery.as_ref().unwrap().waiting());
        if by_person {
            let request = local.state.request;
            local.command(Command::RetryReconnect { request }).unwrap();
        } else {
            network_watch::simulate_wake();
            local.sign_in_tick().unwrap();
        }
        let recovery = local.recovery.as_ref().unwrap();
        assert!(recovery.waiting(), "no try is due");
        assert_eq!(recovery.asked(), by_person);
    }
}
/// #935: choosing a machine is a person's connect too.
#[test]
fn choosing_a_machine_lets_a_blocked_one_connect_again() {
    let request = 100;
    let id = uuid::Uuid::new_v4().to_string();
    for command in [
        Command::Machine {
            request,
            ssh_target: Some("fixture.invalid".into()),
        },
        Command::Machine {
            request,
            ssh_target: None,
        },
        Command::MachineProfile {
            request,
            id: id.clone(),
            revision: 1,
        },
        Command::UseMachine {
            request,
            machine: id,
            environment: OTHER.into(),
        },
        Command::FleetUseMachine {
            request,
            accept: "token".into(),
        },
    ] {
        let name = parked_machine();
        let says = serde_json::to_string(&command).unwrap();
        let (mut local, _events) = stopped_saved_machine();
        let _ = local.command(command);
        assert!(!herdr_client::tmux_daemon::machine_parked(&name), "{says}");
    }
}
/// A machine of its own name whose sign-in was refused.
fn parked_machine() -> String {
    let name = format!("machine-{}.invalid", uuid::Uuid::new_v4().simple());
    let denied = Said::from_stderr(REFUSED[0].as_bytes());
    herdr_client::tmux_daemon::park_machine_fixture(
        &name,
        TransportError::Discovery(DiscoveryError::Authentication(denied)),
    );
    name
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
        let name = parked_machine();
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
/// The card's button sends what its text was about; the one beside it only
/// looks again.
#[gpui::test]
fn the_card_of_a_different_machine_has_a_button_for_it(cx: &mut gpui::TestAppContext) {
    use crate::tmux_snapshot::fit_test_support::fixture_view;
    use crate::tmux_snapshot::other_machine::OtherMachine;
    let other = OtherMachine {
        machine: "spark".into(),
        label: "Spark".into(),
        environment: OTHER.into(),
    };
    let row = serde_json::from_value::<fleet::Fleet>(serde_json::json!({
        "groups": [{"id": "spark", "label": "Spark", "state": "disconnected",
            "conflict": false, "omittedSessions": 0, "sessions": [], "retry": "again",
            "diagnostic": {"phase": "needs-attention", "failure": "other-machine"}}],
        "omittedGroups": 0,
        "preferences": {"revision": 1, "phase": "ready", "error": null}
    }));
    let mut row = row.unwrap();
    row.groups[0].accept = Some("this-one".into());
    let selected = State {
        request: 7,
        surface: Surface::Home,
        home_phase: HomePhase::Unavailable,
        act: Some(Act::SshIdentity),
        status: reconnect::SSH_IDENTITY.into(),
        other_machine: Some(other),
        ..State::default()
    };
    let background = State {
        act: None,
        home_phase: HomePhase::Live,
        other_machine: None,
        fleet: Some(row),
        ..selected.clone()
    };
    for (state, button, takes) in [
        (&selected, "home-act-use", true),
        (&selected, "home-act-action", false),
        (&background, "home-act-use", true),
        (&background, "fleet-use-0", true),
        (&background, "home-act-action", false),
    ] {
        let (sender, receiver) = mpsc::sync_channel(64);
        let state = state.clone();
        let (_, cx) = cx.add_window_view(|window, cx| fixture_view(window, cx, sender, 7, state));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        while receiver.try_recv().is_ok() {}
        let bounds = cx
            .debug_bounds(button)
            .unwrap_or_else(|| panic!("no {button}"));
        cx.simulate_click(bounds.center(), gpui::Modifiers::none());
        let sent: Vec<_> = receiver.try_iter().collect();
        let used = sent.iter().any(|command| match command {
            Command::UseMachine {
                machine,
                environment,
                ..
            } => machine == "spark" && environment == OTHER,
            Command::FleetUseMachine { accept, .. } => accept == "this-one",
            _ => false,
        });
        assert_eq!(used, takes, "{button}");
        assert!(!sent.is_empty(), "{button} sent nothing");
    }
}
