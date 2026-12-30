#![allow(clippy::unwrap_used)]
use super::super::agents::quiet_link_fixture::{snapshot, window};
use super::*;
use herdr_client::tmux_daemon::{FleetCatalog, FleetCatalogSessions, Session};

fn home() -> (Local, mpsc::Receiver<Incoming>) {
    let (local, events, _) = home_of_run();
    (local, events)
}
fn home_of_run() -> (Local, mpsc::Receiver<Incoming>, u64) {
    let (mut local, events) = window(false);
    // A rename holds its session for every window: each test has its own.
    static RUN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0xe0);
    let run = RUN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    listed(&mut local, run);
    (local, events, run)
}
/// The daemon's list is in.
fn listed(local: &mut Local, run: u64) {
    let scope = ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: "11111111-1111-4111-8111-111111111111".into(),
    };
    let session = |name: &str, live: &str| Session {
        live_session_id: format!("live-session.{run:019x}{live}"),
        session_name: name.into(),
        workspace_name: None,
        pane_count: 1,
        window_count: None,
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    };
    let catalog = FleetCatalog {
        servers: vec![ServerRegistration::Online {
            label: "default".into(),
            scope: scope.clone(),
        }],
        sessions: vec![FleetCatalogSessions {
            scope,
            sessions: vec![session("work", "a"), session("notes", "b")],
        }],
        ..snapshot()
    };
    local.receive_catalog(catalog, false).unwrap();
    local.cancel_registry();
    local.stage = None;
}
fn fleet_name(local: &Local, at: usize) -> (String, String) {
    let session = &local.state.fleet.as_ref().unwrap().groups[0].sessions[at];
    (session.id.clone(), session.name.clone())
}
fn phase(local: &Local) -> RenamePhase {
    local.sessions.renames.publication().unwrap().phase
}
/// The daemon said yes: every place shows the new name, before the next list.
#[test]
fn a_renamed_session_shows_its_name_everywhere_at_once() {
    let (mut local, _events) = home();
    let (id, name) = fleet_name(&local, 0);
    let target = (local.targets.values())
        .find(|t| t.live.ends_with(if name == "work" { 'a' } else { 'b' }))
        .unwrap()
        .clone();
    local.show_renamed("local", &target, &id, "release");
    assert_eq!(fleet_name(&local, 0), (id, "release".into()));
    let labels = local.state.sessions.iter().map(|s| (&s.id, &*s.label));
    for (key, label) in labels {
        let renamed = local.targets[key].live == target.live;
        assert_eq!(label == "release", renamed, "{label}");
    }
    assert_eq!(
        local.sessions.tmux_names.get(&target.live).unwrap(),
        "release"
    );
}
#[test]
fn a_session_that_is_gone_is_not_renamed() {
    let (mut local, _events) = home();
    (local.rename_session("other".into(), "release".into(), false)).unwrap();
    assert_eq!(phase(&local), RenamePhase::Failed(GONE.into()));
}
fn opened(local: &Local) -> (String, Route) {
    let (id, name) = fleet_name(local, 0);
    let target = (local.targets.values())
        .find(|t| t.live.ends_with(if name == "work" { 'a' } else { 'b' }))
        .unwrap();
    let route = Route {
        id: "stream".into(),
        request: local.state.request,
        target: target.clone(),
        workspace: "work-1".into(),
        window: None,
        window_panes: Vec::new(),
        notice: None,
    };
    (id, route)
}
fn closed(events: &mpsc::Receiver<Incoming>) -> usize {
    (events.try_iter())
        .filter(
            |event| matches!(event, Incoming::Handoff(Event::Close { id, .. }) if id == "stream"),
        )
        .count()
}
fn answered(local: &mut Local) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while phase(local) == RenamePhase::Pending {
        assert!(Instant::now() < deadline, "no answer");
        local.rename_tick().unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
}
/// The window closes its stream before the daemon is asked, and comes back to
/// the session only when the answer is in, whatever it was.
#[test]
fn an_open_session_is_let_go_first_and_opened_again_after() {
    let (mut local, events) = home();
    let (id, route) = opened(&local);
    let target = route.target.clone();
    local.state.surface = Surface::Workspace;
    local.state.panes = vec![local.listed_pane("pane.one")];
    local.state.selected_pane = Some("pane.one".into());
    local.active = Some(route);
    local.rename_session(id, "release".into(), false).unwrap();
    assert_eq!(closed(&events), 0);
    local.rename_tick().unwrap();
    assert_eq!(closed(&events), 1);
    assert!(local.active.is_none());
    assert_eq!(local.state.surface, Surface::Workspace);
    // Its recovery is due at once, and waits.
    local.recovery.as_mut().unwrap().make_due();
    local.reconnect_tick().unwrap();
    assert!(local.stage.is_none(), "opened during the rename");
    answered(&mut local);
    local.reconnect_tick().unwrap();
    let opens = local.stage.as_ref().and_then(Stage::session).unwrap();
    assert_eq!(opens.live, target.live);
}
/// Another window of the app has it open: that one lets go as well, waits,
/// and comes back. A second rename of it has to wait its turn.
#[test]
fn every_window_lets_go_while_one_renames() {
    let (mut local, _events, run) = home_of_run();
    let (mut other, events) = window(false);
    listed(&mut other, run);
    let (id, route) = opened(&other);
    other.active = Some(route);
    other.let_go_tick().unwrap();
    assert!(other.active.is_some());
    local
        .rename_session(id.clone(), "release".into(), false)
        .unwrap();
    other.let_go_tick().unwrap();
    assert_eq!(closed(&events), 1);
    assert!(other.active.is_none());
    other.rename_session(id, "mine".into(), false).unwrap();
    assert!(matches!(phase(&other), RenamePhase::Failed(_)));
    other.recovery.as_mut().unwrap().make_due();
    other.reconnect_tick().unwrap();
    assert!(other.recovery.as_ref().unwrap().waiting());
    answered(&mut local);
    other.reconnect_tick().unwrap();
    assert!(!other.recovery.as_ref().unwrap().waiting());
}
/// A click on the session during the rename opens it when that is done.
#[test]
fn an_open_waits_for_the_rename_under_way() {
    let (mut local, _events) = home();
    let (_, route) = opened(&local);
    let (_commands, input) = mpsc::channel();
    let hold = session_let_go::hold(&route.target.scope, &route.target.live);
    local.stage = Some(Stage::Open {
        target: route.target,
        preferred: None,
    });
    for _ in 0..3 {
        assert!(local.turn(&input).unwrap().is_none());
        assert!(!local.submitted && local.stage.is_some());
    }
    drop(hold);
    assert!(local.turn(&input).unwrap().is_none());
    // Sent, or already answered: nobody is there, so it is tried again.
    assert!(local.submitted || !matches!(local.stage, Some(Stage::Open { .. })));
}
/// "New session" while a name is typed saves the name first, and starts the
/// session when that is done.
#[test]
fn a_new_session_waits_for_the_rename_under_way() {
    let (mut local, _events) = home();
    let (id, _) = fleet_name(&local, 0);
    local.rename_session(id, "release".into(), false).unwrap();
    let group = &local.state.fleet.as_ref().unwrap().groups[0];
    let token = group.servers[0].selection.clone().unwrap();
    let request = local.state.request + 1;
    let from = NewSessionFrom::Server(token);
    (local.command(Command::CreateSession { request, from })).unwrap();
    local.start_waiting_session();
    assert!(local.stage.is_none(), "it did not wait");
    answered(&mut local);
    local.start_waiting_session();
    assert!(matches!(local.stage, Some(Stage::PlanSession(_))));
}
/// Home keeps the last session's stream for a minute: that one goes too.
#[test]
fn a_parked_session_is_let_go_first() {
    let (mut local, events, run) = home_of_run();
    let (id, route) = opened(&local);
    local.park.parkable = Some(route.id.clone());
    local.active = Some(route);
    local.home_parking(local.state.request).unwrap();
    listed(&mut local, run);
    assert_eq!(closed(&events), 0);
    local.rename_session(id, "release".into(), false).unwrap();
    local.rename_tick().unwrap();
    assert_eq!(closed(&events), 1);
    assert!(local.recovery.is_none(), "Home stays Home");
}
/// An open that was already asked for comes first; its stream is let go then.
#[test]
fn a_rename_waits_for_the_open_under_way() {
    let (mut local, _events) = home();
    let (id, route) = opened(&local);
    local.stage = Some(Stage::Open {
        target: route.target,
        preferred: None,
    });
    local.submitted = true;
    local.rename_session(id, "release".into(), false).unwrap();
    local.rename_tick().unwrap();
    let running = |local: &Local| {
        let running = local.sessions.renames.running.as_ref().unwrap();
        running.worker.is_some()
    };
    assert!(!running(&local));
    local.stage = None;
    local.submitted = false;
    local.rename_tick().unwrap();
    assert!(running(&local));
}
/// The daemon doesn't answer: the old name stays, and the person hears why.
#[test]
fn a_rename_without_an_answer_keeps_the_old_name() {
    let (mut local, _events) = home();
    let (id, name) = fleet_name(&local, 0);
    (local.rename_session(id.clone(), "release".into(), false)).unwrap();
    assert_eq!(phase(&local), RenamePhase::Pending);
    // One at a time.
    (local.rename_session(id.clone(), "other".into(), false)).unwrap();
    assert_eq!(
        local.sessions.renames.publication().unwrap().name,
        "release"
    );
    answered(&mut local);
    assert!(matches!(phase(&local), RenamePhase::Failed(_)));
    assert_eq!(fleet_name(&local, 0), (id, name));
}
/// An answer that can't be read is no lost connection, and no rename either.
#[test]
fn an_unclear_answer_says_that_the_name_may_have_changed() {
    let unclear = not_renamed(&DaemonError::ActionUncertain {
        operation_id: uuid::Uuid::nil(),
        source: Box::new(DaemonError::ResourceFormat),
    });
    assert!(unclear.contains("couldn't read the answer"), "{unclear}");
    assert!(unclear.contains("may have changed"), "{unclear}");
}
/// Someone else has it open too: this window keeps its stream until the daemon
/// says that it can rename such a session, and for good when it doesn't.
#[test]
fn a_session_that_is_open_elsewhere_is_let_go_only_when_that_helps() {
    let (mut local, events) = home();
    let (id, route) = opened(&local);
    let target = route.target.clone();
    local.state.surface = Surface::Workspace;
    local.active = Some(route);
    (local.rename_session(id.clone(), "release".into(), true)).unwrap();
    assert_eq!(phase(&local), RenamePhase::Pending);
    assert!(local.sessions.renames.busy());
    assert!(!Local::renaming(&target));
    answered(&mut local);
    local.let_go_tick().unwrap();
    assert!(matches!(phase(&local), RenamePhase::Failed(_)));
    assert_eq!(closed(&events), 0);
    assert!(local.active.is_some());
}
