#![allow(clippy::unwrap_used)]
//! #1095: a click makes the first session on another machine, and nothing
//! else does.
use super::super::agents::quiet_link_fixture::{presence, window};
use super::*;
use herdr_client::tmux_daemon::{CatalogWatchError, CreateOutcome, FleetCatalogSessions, Session};

const LIVE: &str = "live-session.0123456789abcdef0123";
/// Home on "Build", another machine whose daemon answers.
struct Home {
    local: Local,
    events: mpsc::Receiver<Incoming>,
    daemon: CatalogIdentity,
}
fn identity() -> CatalogIdentity {
    CatalogIdentity {
        instance_id: uuid::Uuid::new_v4().to_string(),
        environment_id: None,
    }
}
fn catalog(daemon: &CatalogIdentity, sessions: &[&str]) -> FleetCatalog {
    let scope = ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: daemon.instance_id.clone(),
    };
    let sessions: Vec<_> = (sessions.iter())
        .map(|live| Session {
            live_session_id: (*live).into(),
            session_name: "First".into(),
            workspace_name: None,
            pane_count: 1,
            window_count: None,
            last_activity: None,
            favicon: None,
            largest_window_pane_count: None,
        })
        .collect();
    let running = !sessions.is_empty();
    FleetCatalog {
        identity: daemon.clone(),
        service_version: None,
        servers: running
            .then(|| ServerRegistration::Online {
                label: "default".into(),
                scope: scope.clone(),
            })
            .into_iter()
            .collect(),
        sessions: running
            .then_some(FleetCatalogSessions { scope, sessions })
            .into_iter()
            .collect(),
    }
}
fn dropped() -> DaemonError {
    DaemonError::CatalogWatch(Box::new(CatalogWatchError::Closed))
}
impl Home {
    fn new() -> Self {
        let (mut local, events) = window(false);
        local.machine_id = "build".into();
        local.machine_label = "Build".into();
        let mut home = Self {
            local,
            events,
            daemon: identity(),
        };
        home.lists(&[]);
        home
    }
    fn lists(&mut self, sessions: &[&str]) {
        let catalog = catalog(&self.daemon, sessions);
        self.local.stage = None;
        self.local.submitted = false;
        self.local.home_recovered();
        self.local.receive_catalog(catalog, false).unwrap();
    }
    /// What Home shows now.
    fn shown(&mut self) -> Option<RemoteSession> {
        self.local.publish().unwrap();
        let mut last = None;
        for event in self.events.try_iter() {
            if let Incoming::Catalog(state) = event {
                last = Some(*state);
            }
        }
        last.unwrap().remote_session
    }
    #[track_caller]
    fn new_action(&mut self) -> String {
        match self.shown().and_then(|shown| shown.next) {
            Some(Next::New { action }) => action,
            other => panic!("not a new session: {other:?}"),
        }
    }
    #[track_caller]
    fn again_action(&mut self) -> String {
        match self.shown().and_then(|shown| shown.next) {
            Some(Next::Again { action }) => action,
            other => panic!("not the same one again: {other:?}"),
        }
    }
    fn nothing_offered(&mut self) -> bool {
        self.shown().is_none_or(|shown| shown.next.is_none())
    }
    fn notice(&mut self) -> String {
        self.shown().unwrap().notice.unwrap()
    }
    fn click(&mut self, action: String, again: bool) {
        let request = self.local.state.request;
        self.local
            .command(Command::CreateRemoteSession {
                request,
                action,
                again,
            })
            .unwrap();
    }
    /// The request the last click sends, as sent.
    #[track_caller]
    fn sent(&mut self) -> RemoteSessionRequest {
        let Some(Stage::RemoteCreate(request)) = &self.local.stage else {
            panic!("nothing is sent")
        };
        self.local.submitted = true;
        request.clone()
    }
    fn clicked(&mut self) -> RemoteSessionRequest {
        let action = self.new_action();
        self.click(action, false);
        self.sent()
    }
    fn fails(&mut self, error: DaemonError) {
        self.local.submitted = false;
        let stage = self.local.stage.take().unwrap();
        self.local.remote_session_failed(stage, error).unwrap();
    }
    fn answers(&mut self, request: &RemoteSessionRequest) {
        self.local.submitted = false;
        let stage = self.local.stage.take().unwrap();
        let receipt = CreatedSession {
            operation_id: request.operation_id.to_string(),
            daemon_instance_id: self.daemon.instance_id.clone(),
            outcome: CreateOutcome::Created,
            live_session_id: Some(LIVE.into()),
            fleet_session_id: "session.0123456789abcdef".into(),
            workspace_name: "first".into(),
            display_name: "First".into(),
        };
        self.local
            .completed(stage, CatalogResult::Created(receipt))
            .unwrap();
    }
    fn finds(&mut self, sessions: &[&str]) {
        let stage = self.local.stage.take().unwrap();
        assert!(matches!(stage, Stage::RemoteCatalog { .. }));
        let catalog = catalog(&self.daemon, sessions);
        self.local
            .completed(stage, CatalogResult::FleetCatalog(catalog))
            .unwrap();
    }
    /// A drop after the click: it may have made its session.
    fn lost(&mut self) -> RemoteSessionRequest {
        let request = self.clicked();
        self.fails(uncertain(&request, dropped()));
        self.lists(&[]);
        request
    }
    /// "Try again" sends that same request, not a new one.
    #[track_caller]
    fn tries_again(&mut self, request: &RemoteSessionRequest) {
        let action = self.again_action();
        self.click(action, true);
        let again = RemoteSessionRequest {
            again: true,
            ..request.clone()
        };
        assert_eq!(self.sent(), again);
    }
    fn front(&mut self, active: bool) {
        presence(&mut self.local, active);
    }
    #[track_caller]
    fn opened(&self) {
        assert_eq!(self.local.state.surface, Surface::Workspace);
        assert_eq!(self.local.state.selected_session.as_deref(), Some(LIVE));
    }
}
fn uncertain(request: &RemoteSessionRequest, source: DaemonError) -> DaemonError {
    DaemonError::ActionUncertain {
        operation_id: request.operation_id,
        source: Box::new(source),
    }
}

#[test]
fn a_click_makes_one_session_on_the_machine_home_shows_and_opens_it() {
    let mut home = Home::new();
    assert_eq!(home.shown().unwrap().machine, "Build");
    let action = home.new_action();
    home.click(action.clone(), false);
    let request = home.sent();
    assert_eq!(request.daemon, home.daemon);
    // A name of its own, such as calm-falcon.
    assert!(request.display_name.split('-').count() == 2);
    assert!(!request.again);
    // While it runs there is nothing to click, and the old click is used up.
    assert!(home.nothing_offered());
    home.click(action, false);
    assert_eq!(home.sent(), request);
    home.answers(&request);
    home.finds(&[LIVE]);
    home.opened();
}
/// This Mac keeps its own way: its proof, asked of its own daemon.
#[test]
fn this_mac_is_never_offered_this_way() {
    let mut home = Home::new();
    let action = home.new_action();
    // The same empty list, of this Mac.
    home.local.machine_id = "local".into();
    home.local.state.fleet.as_mut().unwrap().groups[0].id = "local".into();
    assert!(home.shown().is_none());
    home.click(action, false);
    assert!(home.local.stage.is_none());
}
#[test]
fn nothing_is_offered_or_sent_unless_the_machine_answers_in_the_front_window() {
    type Change = fn(&mut Home);
    let changes: [(&str, Change); 6] = [
        ("in the background", |home| home.front(false)),
        ("reconnecting", |home| {
            home.local.home_catalog_failed(dropped()).unwrap();
        }),
        ("stopped", |home| {
            home.local
                .home_catalog_failed(DaemonError::RequestStatus(401))
                .unwrap();
        }),
        ("loading", |home| {
            home.local.state.home_phase = HomePhase::Loading;
        }),
        ("a server runs", |home| home.lists(&["live-session.0"])),
        ("a creation elsewhere is not settled", |home| {
            home.local.uncertain_create = Some(uuid::Uuid::new_v4());
        }),
    ];
    for (what, change) in changes {
        let mut home = Home::new();
        let action = home.new_action();
        change(&mut home);
        home.click(action.clone(), false);
        assert!(
            !matches!(home.local.stage, Some(Stage::RemoteCreate(_))),
            "{what}: sent"
        );
        assert!(home.nothing_offered(), "{what}: offered");
        // The click from before is not good afterwards either.
        home.front(true);
        home.local.uncertain_create = None;
        home.lists(&[]);
        assert_ne!(home.new_action(), action, "{what}");
        home.click(action, false);
        assert!(home.local.stage.is_none(), "{what}: an old click was sent");
    }
}
/// Connecting, reconnecting and coming to the front read and never create.
#[test]
fn nothing_is_created_without_a_click() {
    let mut home = Home::new();
    for _ in 0..3 {
        home.front(false);
        home.front(true);
        home.local.home_catalog_failed(dropped()).unwrap();
        home.lists(&[]);
        home.new_action();
        assert!(home.local.stage.is_none());
    }
}
#[test]
fn a_click_that_was_not_sent_yet_is_not_sent_from_the_background() {
    let mut home = Home::new();
    let action = home.new_action();
    home.click(action, false);
    assert!(matches!(home.local.stage, Some(Stage::RemoteCreate(_))));
    home.front(false);
    assert!(home.local.stage.is_none());
    home.front(true);
    home.new_action();
}
/// A drop after the click: "Try again" sends the same request, and only once
/// the machine is connected.
#[test]
fn a_drop_after_the_click_is_tried_again_with_the_same_request() {
    let mut home = Home::new();
    let request = home.clicked();
    home.fails(uncertain(&request, dropped()));
    assert!(home.nothing_offered());
    let words = "The connection to Build dropped. The session may have been created.";
    assert_eq!(home.notice(), words);
    home.lists(&[]);
    assert_eq!(home.notice(), words);
    let action = home.again_action();
    // A new session does not pass for the same one.
    home.click(action.clone(), false);
    assert!(home.local.stage.is_none());
    home.click(action, true);
    let again = home.sent();
    assert!(again.again);
    assert_eq!(
        (&again.operation_id, &again.display_name, &again.daemon),
        (
            &request.operation_id,
            &request.display_name,
            &request.daemon
        )
    );
    home.answers(&again);
    home.finds(&[LIVE]);
    home.opened();
}
/// The session it may have made is listed, and nobody knows whose it is.
#[test]
fn it_can_be_tried_again_while_a_server_runs() {
    let mut home = Home::new();
    let request = home.clicked();
    home.fails(uncertain(&request, dropped()));
    home.lists(&[LIVE]);
    home.again_action();
}
#[test]
fn a_link_that_ends_during_the_request_keeps_it_for_another_try() {
    let mut home = Home::new();
    let request = home.clicked();
    home.local.drop_link().unwrap();
    assert!(home.notice().contains("may have been created"));
    let action = home.again_action();
    home.click(action, true);
    assert_eq!(home.sent().operation_id, request.operation_id);
}
/// It says nothing about the first try, which may have made the session.
#[test]
fn trying_again_without_reaching_the_machine_keeps_the_request_and_says_so() {
    for error in [dropped(), DaemonError::RequestStatus(503)] {
        let mut home = Home::new();
        let request = home.lost();
        home.tries_again(&request);
        home.fails(error);
        for _ in 0..2 {
            assert_eq!(
                home.notice(),
                "Couldn't try again on Build. The session may have been created."
            );
            home.lists(&[]);
        }
        home.tries_again(&request);
    }
}
#[test]
fn trying_again_from_a_window_that_left_the_front_keeps_the_request_and_says_so() {
    let mut home = Home::new();
    let request = home.lost();
    let action = home.again_action();
    home.click(action, true);
    home.front(false);
    assert!(home.local.stage.is_none());
    home.front(true);
    assert_eq!(
        home.notice(),
        "Couldn't try again on Build. The session may have been created."
    );
    home.tries_again(&request);
}
#[test]
fn a_refresh_keeps_the_request_that_may_have_made_a_session() {
    let mut home = Home::new();
    let request = home.lost();
    let words = home.notice();
    let next = home.local.state.request + 1;
    (home.local)
        .command(Command::Refresh { request: next })
        .unwrap();
    home.lists(&[]);
    assert_eq!(home.notice(), words);
    home.tries_again(&request);
}
#[test]
fn a_click_on_an_older_home_sends_nothing() {
    let mut home = Home::new();
    let action = home.new_action();
    home.local.state.request += 1;
    (home.local)
        .command(Command::CreateRemoteSession {
            request: home.local.state.request - 1,
            action,
            again: false,
        })
        .unwrap();
    assert!(home.local.stage.is_none());
}
/// Neither a new session nor the last one again.
#[test]
fn nothing_is_offered_when_two_saved_machines_disagree_about_one_daemon() {
    for lost in [false, true] {
        let mut home = Home::new();
        home.daemon.environment_id = Some("shared".into());
        home.lists(&[]);
        if lost {
            home.lost();
        }
        let other = CatalogIdentity {
            environment_id: Some("shared".into()),
            ..identity()
        };
        (home.local.background_fleet).lists_machine("other", catalog(&other, &[]));
        home.shown();
        assert!(!home.local.background_fleet.allows_current());
        assert!(home.nothing_offered(), "lost: {lost}");
    }
}
#[test]
fn nothing_is_offered_while_a_session_reconnects() {
    let mut home = Home::new();
    home.lists(&[LIVE]);
    let target = home.local.targets.values().next().unwrap().clone();
    home.lists(&[]);
    let action = home.new_action();
    home.local.recovery = Some(reconnect::Recovery::of(target));
    home.click(action, false);
    assert!(home.local.stage.is_none());
    assert!(home.nothing_offered());
}
#[test]
fn a_created_session_does_not_open_from_the_background() {
    for listed_late in [false, true] {
        let mut home = Home::new();
        let request = home.clicked();
        home.answers(&request);
        if listed_late {
            home.finds(&[]);
            home.front(false);
            home.lists(&[LIVE]);
        } else {
            home.front(false);
            home.finds(&[LIVE]);
        }
        assert_eq!(home.local.state.surface, Surface::Home);
        // Nor later, by itself.
        home.front(true);
        home.lists(&[LIVE]);
        assert_eq!(home.local.state.surface, Surface::Home);
    }
}
#[test]
fn a_restarted_daemon_is_not_asked_again() {
    let mut home = Home::new();
    let request = home.clicked();
    home.fails(uncertain(&request, dropped()));
    home.daemon = identity();
    home.lists(&[]);
    assert_eq!(
        home.notice(),
        "Build restarted. Check its list before you create another session."
    );
    let next = home.clicked();
    assert_ne!(next.operation_id, request.operation_id);
    assert!(!next.again);
}
#[test]
fn every_refusal_says_so_and_offers_a_new_session() {
    let refusals = [
        (
            DaemonError::ServerChanged,
            "Someone started tmux on Build first. No session was created.",
        ),
        (
            DaemonError::ActionUnknown,
            "Tmux IDE on Build is too old to create this session. Update it there, then try again.",
        ),
        (
            DaemonError::ActionRefused("No shell".into()),
            "Couldn't create the session on Build: No shell",
        ),
        (
            DaemonError::ActionRefused(String::new()),
            "Couldn't create the session on Build.",
        ),
        (dropped(), "Couldn't create the session on Build."),
    ];
    for (error, words) in refusals {
        let mut home = Home::new();
        let request = home.clicked();
        home.fails(error);
        // The list is read again: it says what runs there now.
        assert!(home.local.home.active());
        home.lists(&[]);
        assert_eq!(home.notice(), words);
        assert_ne!(home.clicked().operation_id, request.operation_id);
        assert!(home.shown().unwrap().busy);
        assert_eq!(home.notice(), "Creating a session on Build…");
    }
}
#[test]
fn an_answer_that_says_nothing_can_be_tried_again() {
    let mut home = Home::new();
    let request = home.clicked();
    home.fails(uncertain(&request, DaemonError::ResourceFormat));
    home.lists(&[]);
    assert_eq!(
        home.notice(),
        "It isn't clear whether the session was created on Build. Look for it in the list, or try again."
    );
    home.again_action();
}
#[test]
fn a_session_that_is_listed_late_opens_by_itself() {
    let mut home = Home::new();
    let request = home.clicked();
    home.answers(&request);
    home.finds(&[]);
    assert_eq!(home.notice(), local_creation::NOT_LISTED);
    // Until then no second one.
    assert!(home.nothing_offered());
    home.lists(&[LIVE]);
    home.opened();
}
#[test]
fn another_machine_starts_without_the_last_ones_words() {
    let mut home = Home::new();
    let request = home.clicked();
    home.fails(uncertain(&request, dropped()));
    home.local
        .switch_source(
            home.local.state.request + 1,
            CatalogSource::Local("/nonexistent-other/daemon.json".into()),
            "other".into(),
            "Other".into(),
            None,
        )
        .unwrap();
    assert!(home.shown().is_none());
}
/// A click while something else runs is kept until that is done, and Home
/// says so meanwhile. One that nothing comes of is answered.
#[test]
fn a_click_is_never_lost() {
    for leaves in [false, true] {
        let mut home = Home::new();
        let action = home.new_action();
        home.local.stage = Some(Stage::Machines {
            change: Some((
                herdr_client::tmux_daemon::SavedMachineRegistry {
                    version: 1,
                    machines: Vec::new(),
                },
                herdr_client::tmux_daemon::MachineChange::Disable { id: "x".into() },
            )),
        });
        home.click(action, false);
        let shown = home.shown().unwrap();
        assert!(shown.busy && shown.next.is_none());
        home.local.first_click_tick().unwrap();
        assert!(matches!(home.local.stage, Some(Stage::Machines { .. })));
        if leaves {
            presence(&mut home.local, false);
        }
        home.local.stage = None;
        home.local.first_click_tick().unwrap();
        let sent = matches!(home.local.stage, Some(Stage::RemoteCreate(_)));
        assert_eq!(sent, !leaves);
        assert_eq!(home.shown().is_some_and(|shown| shown.busy), sent);
    }
    let mut home = Home::new();
    home.new_action();
    home.click("old".into(), false);
    assert!(home.events.try_iter().count() > 0, "no answer");
}
