#![allow(clippy::unwrap_used)]
//! #1156: one click, one session, under a name that the app chose.
use super::super::agents::quiet_link_fixture::{presence, snapshot, window};
use super::*;
use herdr_client::tmux_daemon::{CreateOutcome, FleetCatalog, FleetCatalogSessions, Session};

const CODE: &str = "0123456789abcdef0123";

fn scope() -> ServerScope {
    ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: "11111111-1111-4111-8111-111111111111".into(),
    }
}
fn listed(name: &str, live: char) -> Session {
    Session {
        live_session_id: format!("live-session.{}", live.to_string().repeat(20)),
        session_name: name.into(),
        workspace_name: None,
        pane_count: 1,
        window_count: None,
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    }
}
fn catalog(scope: &ServerScope, sessions: Vec<Session>) -> FleetCatalog {
    FleetCatalog {
        servers: vec![ServerRegistration::Online {
            label: "default".into(),
            scope: scope.clone(),
        }],
        sessions: vec![FleetCatalogSessions {
            scope: scope.clone(),
            sessions,
        }],
        ..snapshot()
    }
}
fn lists(local: &mut Local, scope: &ServerScope, sessions: Vec<Session>) {
    local.stage = None;
    local.submitted = false;
    local.home_recovered();
    (local.receive_catalog(catalog(scope, sessions), false)).unwrap();
    // The machines that are read after a list are not what is tested.
    local.cancel_registry();
    local.stage = None;
}
/// Home, with one session on this Mac's server.
fn home() -> (Local, mpsc::Receiver<Incoming>) {
    let (mut local, events) = window(false);
    lists(&mut local, &scope(), vec![listed("work", 'a')]);
    (local, events)
}
fn server_token(local: &Local) -> String {
    let group = &local.state.fleet.as_ref().unwrap().groups[0];
    group.servers[0].selection.clone().unwrap()
}
fn click(local: &mut Local, from: NewSessionFrom) {
    let request = local.state.request + 1;
    (local.command(Command::CreateSession { request, from })).unwrap();
    assert_eq!(local.state.request, request, "the click has no answer");
}
fn click_server(local: &mut Local) {
    let token = server_token(local);
    click(local, NewSessionFrom::Server(token));
}
#[track_caller]
fn planning(local: &Local) -> &Start {
    match &local.stage {
        Some(Stage::PlanSession(start)) => start,
        _ => panic!("no session is planned"),
    }
}
fn plan(name: &str) -> SessionPlan {
    SessionPlan {
        operation_id: uuid::Uuid::new_v4(),
        name: name.into(),
        cwd: None,
    }
}
/// The names are read, and the request goes out.
fn planned(local: &mut Local, name: &str) -> uuid::Uuid {
    let start = planning(local).clone();
    let plan = plan(name);
    let operation = plan.operation_id;
    local.session_planned(start, plan);
    local.submitted = true;
    operation
}
fn answers(local: &mut Local, outcome: CreateOutcome, live: Option<String>) {
    local.submitted = false;
    let Some(Stage::Create { start, plan, again }) = local.stage.take() else {
        panic!("nothing was sent")
    };
    let receipt = CreatedSession {
        operation_id: plan.operation_id.to_string(),
        daemon_instance_id: snapshot().identity.instance_id,
        outcome,
        live_session_id: live,
        fleet_session_id: "session.0123456789abcdef".into(),
        workspace_name: format!("{}-{CODE}", plan.name),
        display_name: plan.name.clone(),
    };
    local.session_created(start, plan, again, receipt).unwrap();
}
/// A change of the saved machines is on its way, which a click never ends.
fn busy(local: &mut Local) {
    let registry = herdr_client::tmux_daemon::SavedMachineRegistry {
        version: 1,
        machines: Vec::new(),
    };
    let change = herdr_client::tmux_daemon::MachineChange::Disable { id: "x".into() };
    local.stage = Some(Stage::Machines {
        change: Some((registry, change)),
    });
    local.submitted = true;
}
fn fails(local: &mut Local, error: DaemonError) {
    local.submitted = false;
    let stage = local.stage.take().unwrap();
    local.session_failed(stage, error).unwrap();
    local.cancel_registry();
    local.stage = None;
}
/// As [`fails`], and what the loop does next stays.
fn fails_at(local: &mut Local, error: DaemonError) {
    local.submitted = false;
    let stage = local.stage.take().unwrap();
    local.session_failed(stage, error).unwrap();
}
fn tempfile_folder() -> String {
    let name = format!("tmux-ide-{}", uuid::Uuid::new_v4());
    let folder = std::env::temp_dir().join(name);
    std::fs::create_dir(&folder).unwrap();
    folder.to_str().unwrap().to_owned()
}
fn lost(source: DaemonError) -> DaemonError {
    DaemonError::ActionUncertain {
        operation_id: uuid::Uuid::new_v4(),
        source: Box::new(source),
    }
}
fn phase(local: &Local) -> CreatePhase {
    (local.state.create_session.as_ref()).map_or(CreatePhase::Idle, |c| c.phase.clone())
}
fn why(local: &Local) -> &str {
    let create = local.state.create_session.as_ref().unwrap();
    create.error.as_deref().unwrap_or_default()
}
#[test]
fn a_click_starts_one_session_and_opens_it() {
    let (mut local, _events) = home();
    click_server(&mut local);
    assert!(planning(&local).beside.is_none());
    assert!(phase(&local) == CreatePhase::Pending);
    // Home keeps its list meanwhile.
    assert_eq!(local.state.surface, Surface::Home);
    assert_eq!(local.state.home_phase, HomePhase::Live);
    assert_eq!(local.state.sessions[0].label, "work");
    // The second half of a double click, before and after the names are read.
    click_server(&mut local);
    planning(&local);
    let operation = planned(&mut local, "calm-falcon");
    click_server(&mut local);
    assert!(matches!(
        &local.stage,
        Some(Stage::Create { plan, .. }) if plan.operation_id == operation
    ));
    let live = format!("live-session.{}", "c".repeat(20));
    answers(&mut local, CreateOutcome::Created, Some(live.clone()));
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
    assert_eq!(local.state.surface, Surface::Workspace);
    let selected = local.state.selected_session.clone().unwrap();
    assert_eq!(local.targets.get(&selected).map(|t| &t.live), Some(&live));
    let shown = local.state.sessions.iter().find(|s| s.id == selected);
    assert_eq!(shown.unwrap().label, "calm-falcon");
}
/// Two windows took the same name at once: the daemon gives the second one the
/// first one's session, which must not open as if it were new.
#[test]
fn a_name_that_was_just_taken_gives_way_to_another() {
    let (mut local, _events) = home();
    click_server(&mut local);
    for n in 1..TRIES {
        let name = format!("name-{n}");
        planned(&mut local, &name);
        let live = format!("live-session.{}", "a".repeat(20));
        answers(&mut local, CreateOutcome::Adopted, Some(live));
        assert_eq!(local.state.surface, Surface::Home);
        assert_eq!(planning(&local).refused.len(), n);
        assert_eq!(planning(&local).refused.last(), Some(&name));
    }
    planned(&mut local, "last");
    answers(&mut local, CreateOutcome::Adopted, None);
    assert!(phase(&local) == CreatePhase::Failed);
    assert_eq!(why(&local), "Couldn't find a free name for the session.");
}
/// The daemon answers a repeated request with the session it made for it.
#[test]
fn a_lost_answer_is_asked_for_again_with_the_same_request() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    assert!(phase(&local) == CreatePhase::Failed);
    assert_eq!(
        why(&local),
        "The connection dropped. The session may have been created."
    );
    lists(&mut local, &scope(), vec![listed("work", 'a')]);
    assert!(phase(&local) == CreatePhase::Failed, "the list changed it");
    // Also when something else runs at the click, and it goes later.
    busy(&mut local);
    click(&mut local, NewSessionFrom::Again);
    assert!(matches!(local.stage, Some(Stage::Machines { .. })));
    local.stage = None;
    local.start_waiting_session();
    let Some(Stage::Create { plan, again, .. }) = &local.stage else {
        panic!("another session is made")
    };
    assert_eq!((plan.operation_id, *again), (operation, true));
    let live = format!("live-session.{}", "c".repeat(20));
    answers(&mut local, CreateOutcome::Replayed, Some(live));
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}
#[test]
fn a_list_with_the_lost_session_ends_the_failure() {
    let (mut local, _events) = home();
    click_server(&mut local);
    planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    let made = listed(&format!("calm-falcon-{CODE}"), 'c');
    lists(&mut local, &scope(), vec![made]);
    assert!(phase(&local) == CreatePhase::Idle);
    assert_eq!(local.state.sessions[0].label, "calm-falcon");
}
fn restarted() -> ServerScope {
    ServerScope {
        generation: "22222222-2222-4222-8222-222222222222".into(),
        ..scope()
    }
}
/// The service restarted on the same tmux, which has the session.
#[test]
fn a_new_service_that_lists_the_lost_session_ends_the_failure() {
    for error in [DaemonError::OwnerExited, DaemonError::ServerChanged] {
        let (mut local, _events) = home();
        click_server(&mut local);
        planned(&mut local, "calm-falcon");
        fails(&mut local, lost(error));
        assert!(why(&local).ends_with("The session may have been created."));
        let made = listed(&format!("calm-falcon-{CODE}"), 'c');
        lists(&mut local, &restarted(), vec![made]);
        assert!(phase(&local) == CreatePhase::Idle);
    }
}
/// The same name on another tmux is another session.
#[test]
fn a_session_of_another_server_does_not_end_the_failure() {
    let (mut local, _events) = home();
    click_server(&mut local);
    planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    let other = ServerScope {
        server_id: "another-server".into(),
        ..scope()
    };
    let same = listed(&format!("calm-falcon-{CODE}"), 'c');
    lists(&mut local, &other, vec![same]);
    assert!(why(&local).ends_with("The session may have been created."));
}
/// Not in its list yet: the same request goes to the new service, which gives
/// the session of that name and folder when there is one.
#[test]
fn try_again_on_a_new_service_makes_no_second_session() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    lists(&mut local, &restarted(), vec![]);
    click(&mut local, NewSessionFrom::Again);
    let (plan, again) = sends(&local);
    assert_eq!((plan.operation_id, again), (operation, true));
    let live = format!("live-session.{}", "c".repeat(20));
    answers(&mut local, CreateOutcome::Adopted, Some(live));
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}
#[track_caller]
fn sends(local: &Local) -> (&SessionPlan, bool) {
    match &local.stage {
        Some(Stage::Create { plan, again, .. }) => (plan, *again),
        _ => panic!("nothing is sent"),
    }
}
/// The second try never reached the daemon. The first may have made one, so
/// it is still that one that goes.
#[test]
fn a_second_try_that_fails_does_not_forget_the_first() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    for error in [DaemonError::RequestStatus(500), DaemonError::OwnerExited] {
        lists(&mut local, &scope(), vec![listed("work", 'a')]);
        click(&mut local, NewSessionFrom::Again);
        let (plan, again) = sends(&local);
        assert_eq!((plan.operation_id, again), (operation, true));
        fails(&mut local, error);
    }
    // It was taken from the loop before it was sent.
    lists(&mut local, &scope(), vec![listed("work", 'a')]);
    click(&mut local, NewSessionFrom::Again);
    local.cancel_new_session();
    assert!(local.sessions.start.may_have_made_one());
}
/// The same name in the same folder, until that name is another session's.
#[test]
fn try_again_keeps_the_name_and_the_folder() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let start = planning(&local).clone();
    let folder = std::env::temp_dir().to_str().unwrap().to_owned();
    let first = SessionPlan {
        cwd: Some(folder),
        ..plan("api")
    };
    local.session_planned(start, first.clone());
    fails(&mut local, DaemonError::RequestStatus(500));
    // Not made for sure, so one with that name in the list is another's.
    lists(&mut local, &scope(), vec![listed("api", 'b')]);
    assert!(phase(&local) == CreatePhase::Failed);
    click(&mut local, NewSessionFrom::Again);
    let (plan, again) = sends(&local);
    assert_eq!((&plan.name, &plan.cwd), (&first.name, &first.cwd));
    assert!(!again);
    let live = format!("live-session.{}", "b".repeat(20));
    answers(&mut local, CreateOutcome::Adopted, Some(live));
    assert_eq!(planning(&local).refused, ["api"]);
}
/// "New session" after a failure is a new one, not "Try again".
#[test]
fn another_click_makes_another_session() {
    let (mut local, _events) = home();
    click_server(&mut local);
    planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    lists(&mut local, &scope(), vec![listed("work", 'a')]);
    click_server(&mut local);
    planning(&local);
}
/// A pane can stay in a folder that is gone: the session gets a readable
/// name in the home folder, as without a project.
#[test]
fn a_folder_that_is_gone_is_not_used() {
    let here = std::env::temp_dir().to_str().unwrap().to_owned();
    let gone = format!("{here}/tmux-ide-{}", uuid::Uuid::new_v4());
    for (machine, folder, used) in [
        ("local", &here, true),
        ("local", &gone, false),
        // Another machine's folders can't be seen from here.
        ("build", &gone, true),
    ] {
        let (mut local, _events) = home();
        click_server(&mut local);
        let mut start = planning(&local).clone();
        start.machine = machine.into();
        start.beside = Some(EditorTarget {
            generation: scope().generation,
            workspace_name: "work".into(),
            live_session_id: format!("live-session.{}", "a".repeat(20)),
            semantic_pane_id: "pane-a".into(),
        });
        let plan = SessionPlan {
            cwd: Some(folder.clone()),
            ..plan("api")
        };
        local.session_planned(start, plan);
        match used {
            true => assert_eq!(sends(&local).0.name, "api"),
            false => assert!(planning(&local).beside.is_none()),
        }
    }
}
/// Another machine's folder can't be looked at. Its daemon says that it can't
/// be used, and the session starts in the home folder, which it says.
#[test]
fn a_folder_that_the_daemon_refuses_gives_way_to_the_home_folder() {
    for again in [false, true] {
        let (mut local, _events) = home();
        click_server(&mut local);
        let mut start = planning(&local).clone();
        start.machine = "build".into();
        let refused = SessionPlan {
            cwd: Some("/srv/old-web".into()),
            ..plan("old-web")
        };
        local.stage = Some(Stage::Create {
            start,
            plan: refused,
            again,
        });
        fails_at(&mut local, lost(DaemonError::FolderUnavailable));
        assert!(planning(&local).beside.is_none());
        assert_eq!(local.sessions.start.notice(), None);
        planned(&mut local, "calm-falcon");
        assert_eq!(sends(&local).0.cwd, None);
        let live = format!("live-session.{}", "c".repeat(20));
        answers(&mut local, CreateOutcome::Created, Some(live));
        let notice = local.sessions.start.notice().unwrap();
        assert_eq!(notice.request, local.state.request);
        assert_eq!(
            notice.text,
            "Couldn't start in “old-web”. The session is in the home folder."
        );
        // The next one has nothing to say.
        click_server(&mut local);
        assert_eq!(local.sessions.start.notice(), None);
    }
}
/// #1256: no other error says that nothing was made, and a daemon up to 2.9.38
/// answers a folder that is gone as it does a tmux that doesn't answer. So no
/// session starts in the home folder, and "Try again" sends the same request.
#[test]
fn any_other_error_keeps_the_same_request_in_the_same_folder() {
    let statuses = [400, 404, 409, 422, 429, 500, 503].map(DaemonError::RequestStatus);
    let others = [DaemonError::OwnerExited, DaemonError::ResourceFormat];
    for error in statuses.into_iter().chain(others) {
        let says = format!("{error}");
        let (mut local, _events) = home();
        click_server(&mut local);
        let mut start = planning(&local).clone();
        start.beside = None;
        // Gone here too, which says nothing about the first try.
        let first = SessionPlan {
            cwd: Some("/srv/old-web".into()),
            ..plan("old-web")
        };
        local.stage = Some(Stage::Create {
            start,
            plan: first.clone(),
            again: false,
        });
        let mut error = Some(error);
        for _ in 0..2 {
            let error = error.take().unwrap_or(DaemonError::RequestStatus(503));
            fails(&mut local, lost(error));
            assert!(phase(&local) == CreatePhase::Failed, "{says}");
            assert!(why(&local).contains("created"), "{says}: {}", why(&local));
            assert!(!why(&local).contains("no session"), "{says}");
            assert_ne!(why(&local), "Couldn't create the session.", "{says}");
            lists(&mut local, &scope(), vec![listed("work", 'a')]);
            click(&mut local, NewSessionFrom::Again);
            assert_eq!(sends(&local), (&first, true), "{says}");
        }
    }
}
/// #1256: the server of the first try is offline and another one runs. "Try
/// again" makes nothing there, and goes on once its own server is back.
#[test]
fn try_again_waits_for_the_server_of_the_first_try() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::OwnerExited));
    let other = ServerScope {
        server_id: format!("tmux-server.{}", "b".repeat(32)),
        ..scope()
    };
    lists(&mut local, &other, vec![listed("other", 'b')]);
    for _ in 0..2 {
        click(&mut local, NewSessionFrom::Again);
        assert!(local.stage.is_none(), "something is sent");
        assert!(phase(&local) == CreatePhase::Failed);
        assert_eq!(why(&local), NOT_BACK);
    }
    lists(&mut local, &restarted(), vec![]);
    click(&mut local, NewSessionFrom::Again);
    assert_eq!(sends(&local).0.operation_id, operation);
    assert!(
        matches!(&local.stage, Some(Stage::Create { start, .. }) if start.scope == restarted())
    );
}
/// Without its list, or on another machine, the request would go by way of a
/// catalog, which starts a new one.
#[test]
fn try_again_never_becomes_a_new_request_by_way_of_a_catalog() {
    let unlisted = |local: &mut Local| local.catalog_identity = None;
    let elsewhere = |local: &mut Local| local.machine_id = "build".into();
    for change in [&unlisted as &dyn Fn(&mut Local), &elsewhere] {
        let (mut local, _events) = home();
        click_server(&mut local);
        let operation = planned(&mut local, "calm-falcon");
        fails(&mut local, lost(DaemonError::OwnerExited));
        let (identity, machine) = (local.catalog_identity.clone(), local.machine_id.clone());
        change(&mut local);
        click(&mut local, NewSessionFrom::Again);
        assert!(local.stage.is_none(), "something is sent");
        (local.catalog_identity, local.machine_id) = (identity, machine);
        click(&mut local, NewSessionFrom::Again);
        assert_eq!(sends(&local).0.operation_id, operation);
    }
}
/// A first try that surely made nothing can go to another server.
#[test]
fn try_again_takes_another_server_when_nothing_was_sent() {
    let (mut local, _events) = home();
    click_server(&mut local);
    planned(&mut local, "calm-falcon");
    fails(&mut local, DaemonError::ServerChanged);
    let other = ServerScope {
        server_id: format!("tmux-server.{}", "b".repeat(32)),
        ..scope()
    };
    lists(&mut local, &other, vec![]);
    click(&mut local, NewSessionFrom::Again);
    assert!(matches!(&local.stage, Some(Stage::Create { start, .. }) if start.scope == other));
}
/// The folder went away after the first try.
#[test]
fn try_again_leaves_a_folder_that_is_gone_since() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let start = planning(&local).clone();
    let folder = tempfile_folder();
    let first = SessionPlan {
        cwd: Some(folder.clone()),
        ..plan("api")
    };
    local.session_planned(start, first);
    fails(&mut local, DaemonError::RequestStatus(500));
    std::fs::remove_dir(&folder).unwrap();
    lists(&mut local, &scope(), vec![listed("work", 'a')]);
    click(&mut local, NewSessionFrom::Again);
    assert_eq!(planning(&local).left.as_ref(), Some(&folder));
}
/// The service that answers is another one by now, or its server changed while
/// it made the session: the same request goes to the one that runs now.
#[test]
fn a_restarted_server_gets_the_same_request() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::RequestStatus(409)));
    assert_eq!(why(&local), MAYBE_MADE);
    let restarted = restarted();
    lists(&mut local, &restarted, vec![]);
    click(&mut local, NewSessionFrom::Again);
    let (plan, again) = sends(&local);
    assert_eq!((plan.operation_id, again), (operation, true));
    assert!(matches!(&local.stage, Some(Stage::Create { start, .. }) if start.scope == restarted));
}
#[test]
fn a_refusal_says_so_and_can_be_tried_again() {
    let (mut local, _events) = home();
    click_server(&mut local);
    fails(&mut local, DaemonError::RequestStatus(500));
    assert!(phase(&local) == CreatePhase::Failed);
    assert_eq!(why(&local), "Couldn't create the session.");
    assert_eq!(local.state.home_phase, HomePhase::Live);
    click(&mut local, NewSessionFrom::Again);
    planning(&local);
    assert!(phase(&local) == CreatePhase::Pending);
}
/// #1245: the daemon answered, but its answer does not say which session it
/// made. The app doesn't call that a failure, reads the list, and only the same
/// request can go again.
#[test]
fn an_answer_that_does_not_read_is_no_failure_to_create() {
    let (mut local, _events) = home();
    click_server(&mut local);
    let operation = planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::ResourceFormat));
    assert_eq!(
        why(&local),
        "It isn't clear whether the session was created. Look for it in the list, or try again."
    );
    lists(&mut local, &scope(), vec![]);
    click(&mut local, NewSessionFrom::Again);
    let (plan, again) = sends(&local);
    assert_eq!((plan.operation_id, again), (operation, true));
}
#[test]
fn on_another_machine_an_unclear_answer_names_it() {
    let (mut local, _events) = home();
    local.machine_id = "build".into();
    local.machine_label = "Build".into();
    lists(&mut local, &scope(), vec![]);
    local.start_on_catalog(scope()).unwrap();
    planned(&mut local, "calm-falcon");
    fails(&mut local, lost(DaemonError::RequestStatus(503)));
    assert_eq!(
        why(&local),
        "It isn't clear whether the session was created on Build. Look for it in the list, or try again."
    );
}
/// A failure belongs to a click: asking for the list ends it.
#[test]
fn a_refresh_ends_the_failure() {
    let (mut local, _events) = home();
    click_server(&mut local);
    fails(&mut local, DaemonError::RequestStatus(500));
    let request = local.state.request + 1;
    local.command(Command::Refresh { request }).unwrap();
    lists(&mut local, &scope(), vec![]);
    assert!(phase(&local) == CreatePhase::Idle);
}
/// In a project, the session starts in the folder of the pane in front.
#[test]
fn beside_an_open_session_it_starts_in_the_panes_folder() {
    for same_server in [true, false] {
        let (mut local, _events) = home();
        let live = format!("live-session.{}", "a".repeat(20));
        let mut open = scope();
        if !same_server {
            open.server_id = format!("tmux-server.{}", "b".repeat(32));
        }
        local.active = Some(Route {
            id: "route".into(),
            request: local.state.request,
            target: Target { scope: open, live },
            workspace: "work".into(),
            window: None,
            notice: None,
            window_panes: Vec::new(),
        });
        local.state.surface = Surface::Workspace;
        local.state.selected_pane = Some("pane-a".into());
        click_server(&mut local);
        let beside = planning(&local).beside.as_ref();
        assert_eq!(
            beside.map(|pane| (&*pane.workspace_name, &*pane.semantic_pane_id)),
            same_server.then_some(("work", "pane-a"))
        );
        // It is not in front any more, so it takes no keys.
        assert!(local.active.is_none());
        assert_eq!(local.state.selected_session, None);
        // A failure goes back to the list, which says why.
        fails(&mut local, DaemonError::RequestStatus(500));
        assert_eq!(local.state.surface, Surface::Home);
        assert_eq!(local.state.sessions[0].label, "work");
        assert!(phase(&local) == CreatePhase::Failed);
    }
}
/// The owner's window read "Unavailable" and "0 of 0 sessions observed": the
/// loop was busy and dropped the click, and the window waited for its answer.
#[test]
fn a_click_while_the_loop_is_busy_is_answered() {
    let (mut local, _events) = home();
    busy(&mut local);
    click_server(&mut local);
    assert!(phase(&local) == CreatePhase::Pending);
    assert!(matches!(local.stage, Some(Stage::Machines { .. })));
    local.stage = None;
    local.start_waiting_session();
    planning(&local);

    let (mut local, _events) = home();
    let token = server_token(&local);
    busy(&mut local);
    let request = local.state.request + 1;
    let command = Command::FleetServer {
        request,
        selection: token,
    };
    local.command(command).unwrap();
    assert_eq!(local.state.request, request);
    assert_eq!(local.state.sessions[0].label, "work");
}
/// The window left the front with the click under way: the session still
/// comes, and a click from behind starts none.
#[test]
fn a_click_needs_the_window_in_front() {
    let (mut local, _events) = home();
    presence(&mut local, false);
    click_server(&mut local);
    assert!(!matches!(local.stage, Some(Stage::PlanSession(_))));
    assert!(phase(&local) == CreatePhase::Failed);
}
#[test]
fn without_a_server_the_click_says_so() {
    let (mut local, _events) = home();
    click(&mut local, NewSessionFrom::Server("old".into()));
    assert!(phase(&local) == CreatePhase::Failed);
    assert_eq!(why(&local), NO_SERVER);
    // There is one after all, and "Try again" finds it.
    click(&mut local, NewSessionFrom::Again);
    assert_eq!(planning(&local).scope, scope());
}
/// Another machine's list comes first; its tmux may have restarted since.
#[test]
fn on_another_machine_the_session_starts_once_its_list_is_in() {
    let (mut local, _events) = home();
    local.machine_id = "build".into();
    let now = ServerScope {
        generation: "22222222-2222-4222-8222-222222222222".into(),
        ..scope()
    };
    lists(&mut local, &now, vec![]);
    local.start_on_catalog(scope()).unwrap();
    let start = planning(&local);
    assert_eq!((&*start.machine, &start.scope), ("build", &now));
    // Its failure is not shown on another machine's list.
    fails(&mut local, DaemonError::RequestStatus(500));
    assert!(phase(&local) == CreatePhase::Failed);
    local.machine_id = "local".into();
    local.creation_status();
    assert!((local.state.create_session.as_ref()).is_none_or(|c| c.phase != CreatePhase::Failed));
}
/// tmux has the daemon's code in the name; the window never shows it.
#[test]
fn the_code_after_a_name_is_not_shown() {
    let (mut local, _events) = window(false);
    let coded = format!("work-{CODE}");
    lists(&mut local, &scope(), vec![listed(&coded, 'a')]);
    assert_eq!(local.state.sessions[0].label, "work");
    let group = &local.state.fleet.as_ref().unwrap().groups[0];
    assert_eq!(group.sessions[0].name, "work");
    assert_eq!(local.sessions.tmux_names.values().next(), Some(&coded));
}

#[cfg(unix)]
#[path = "browser_native_local_new_session_live_tests.rs"]
mod live;
/// No released daemon opens a session with such a name, which would look like
/// a connection that never comes. Home says so and keeps the others.
#[test]
fn a_session_that_no_daemon_can_open_says_so() {
    for (name, says) in [
        ("=y", Some("starts with “=”. Rename it, then")),
        ("a$b", Some("has “$” in it. Rename it, then")),
        (
            "$x",
            Some("has “$” in it. Rename it with tmux in Terminal, then"),
        ),
        ("a=b", None),
    ] {
        for surface in [Surface::Home, Surface::Workspace] {
            let (mut local, _events) = home();
            lists(&mut local, &scope(), vec![listed(name, 'b')]);
            local.state.surface = surface;
            let key = local.state.sessions[0].id.clone();
            let request = local.state.request + 1;
            (local.command(Command::Session { request, id: key })).unwrap();
            assert_eq!(local.state.request, request);
            let opens = matches!(local.stage, Some(Stage::Open { .. }));
            assert_eq!(opens, says.is_none(), "{name}");
            let notice = local.state.home_notice.clone().unwrap_or_default();
            assert!(notice.contains(says.unwrap_or_default()), "{notice}");
            local.cancel_registry();
        }
    }
}
