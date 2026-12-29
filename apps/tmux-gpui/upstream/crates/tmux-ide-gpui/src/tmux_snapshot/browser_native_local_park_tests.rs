#![allow(clippy::unwrap_used)]
//! #978: Home parks a 126 route; Back to the same session and server
//! generation within the minute resumes it with no open and no issue.
use super::super::*;
use super::*;
use herdr_client::tmux_daemon::{CatalogIdentity, FleetCatalog, FleetCatalogSessions, Session};
use herdr_client::tmux_handoff::Handoff;

const SERVER: &str = "tmux-server.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const GEN: &str = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";
const OTHER_GEN: &str = "f12df9ff-85e9-41e1-8b6a-b107161b7bef";

fn fixture() -> (Local, mpsc::Receiver<Incoming>) {
    let path = PathBuf::from("/nonexistent-native-park-test/daemon.json");
    let (events, receiver) = mpsc::sync_channel(64);
    (
        Local {
            machine_id: "local".into(),
            machine_label: "Local".into(),
            catalog_identity: None,
            service_version: None,
            worker: CatalogWorker::spawn(path.clone()).unwrap(),
            events: events.into(),
            state: State {
                home_phase: HomePhase::Live,
                ..State::default()
            },
            targets: BTreeMap::new(),
            stage: None,
            waiting_history: None,
            submitted: false,
            window_notice: None,
            active: None,
            split: split::Reader::new(path.clone()).unwrap(),
            foreground: true,
            presence_revision: 0,
            editor: Default::default(),
            browser_controls: Default::default(),
            owner: Default::default(),
            uncertain_create: None,
            local_creation: Default::default(),
            sessions: Default::default(),
            agents: Default::default(),
            appearance: None,
            recovery: None,
            flap: Default::default(),
            empty_open: Default::default(),
            sign_ins: Default::default(),
            home: Default::default(),
            background_fleet: Default::default(),
            registry: Default::default(),
            preferences: Default::default(),
            navigation: Default::default(),
            registry_worker: Some(CatalogWorker::spawn(path.clone()).unwrap()),
            registry_dirty: false,
            local_record: Some(path.clone()),
            sources: NativeOwner::new(CatalogSource::Local(path.clone())),
            selected_profile: None,
            resume: None,
            park: Default::default(),
            listed_panes: Default::default(),
        },
        receiver,
    )
}
fn live(name: &str) -> String {
    format!("live-session.{name:a<20}")
}
/// One server of generation `generation` with sessions `one` and `two`.
fn catalog(generation: &str) -> FleetCatalog {
    let scope = ServerScope {
        server_id: SERVER.into(),
        generation: generation.into(),
    };
    let session = |name: &str| Session {
        live_session_id: live(name),
        session_name: name.into(),
        workspace_name: None,
        pane_count: 2,
        window_count: Some(1),
        last_activity: None,
        favicon: None,
        largest_window_pane_count: None,
    };
    FleetCatalog {
        service_version: None,
        identity: CatalogIdentity {
            instance_id: uuid::Uuid::new_v4().to_string(),
            environment_id: None,
        },
        servers: vec![ServerRegistration::Online {
            label: "Test".into(),
            scope: scope.clone(),
        }],
        sessions: vec![FleetCatalogSessions {
            scope,
            sessions: vec![session("one"), session("two")],
        }],
    }
}
fn drain(events: &mpsc::Receiver<Incoming>) -> Vec<Incoming> {
    events.try_iter().collect()
}
fn key(local: &Local, label: &str) -> String {
    let choice = local.state.sessions.iter().find(|c| c.label == label);
    choice.unwrap().id.clone()
}
fn handoff(generation: &str, many_pane: bool) -> Box<Handoff> {
    let mut handoff = Handoff::parse(&serde_json::to_vec(&serde_json::json!({"descriptor":{"protocolVersion":2,"webSocketUrl":"ws://127.0.0.1:4111/v2/terminal/pane-streams/redeem","subprotocol":herdr_client::tmux_stream::SUBPROTOCOL,"redemptionTicket":format!("ps2_{}","a".repeat(43)),"daemonInstanceId":generation,"requestId":"b987f903-e864-43dd-8591-8d0a464ca6e8","expiresAt":9_999_999_999_999u64,"panes":["pane.a","pane.b"],"effectiveViewerMode":"interactive"},"origin":"http://127.0.0.1:4000","hostClientId":"native.test","workspaceName":"workspace","selectedPane":"pane.a"})).unwrap()).unwrap();
    handoff.many_pane = many_pane;
    Box::new(handoff)
}
/// The catalog of `generation` is loaded and session `label` opened as
/// `request` on a stream that did or did not offer 126.
fn opened(local: &mut Local, label: &str, request: u64, generation: &str, many_pane: bool) {
    local.receive_catalog(catalog(generation), false).unwrap();
    local.open(request, key(local, label), None).unwrap();
    let stage = local.stage.take().unwrap();
    local
        .completed(
            stage,
            CatalogResult::Opened {
                workspace_name: "workspace".into(),
                panes: vec!["pane.a".into(), "pane.b".into()],
                windows: None,
            },
        )
        .unwrap();
    let stage = local.stage.take().unwrap();
    local
        .completed(stage, CatalogResult::Issued(handoff(generation, many_pane)))
        .unwrap();
}
fn parks(events: &[Incoming]) -> Vec<(String, u64)> {
    (events.iter())
        .filter_map(|event| match event {
            Incoming::Handoff(Event::Park { id, request }) => Some((id.clone(), *request)),
            _ => None,
        })
        .collect()
}
fn closes(events: &[Incoming]) -> Vec<(String, u64)> {
    (events.iter())
        .filter_map(|event| match event {
            Incoming::Handoff(Event::Close { id, request, .. }) => Some((id.clone(), *request)),
            _ => None,
        })
        .collect()
}
fn resumes(events: &[Incoming]) -> Vec<(String, u64, String)> {
    (events.iter())
        .filter_map(|event| match event {
            Incoming::Handoff(Event::Resume {
                id, request, pane, ..
            }) => Some((id.clone(), *request, pane.clone())),
            _ => None,
        })
        .collect()
}
fn opens(events: &[Incoming]) -> usize {
    (events.iter())
        .filter(|event| matches!(event, Incoming::Handoff(Event::Open { .. })))
        .count()
}
/// Home with session `one` open on a 126 stream, and Home's catalog back.
fn parked_on_home(generation: &str) -> (Local, mpsc::Receiver<Incoming>, String) {
    let (mut local, events) = fixture();
    opened(&mut local, "one", 4, GEN, true);
    let id = local.active.as_ref().unwrap().id.clone();
    drain(&events);
    local.home_parking(5).unwrap();
    let home = drain(&events);
    assert_eq!(parks(&home), [(id.clone(), 4)]);
    assert!(closes(&home).is_empty());
    assert!(local.active.is_none());
    local.receive_catalog(catalog(generation), false).unwrap();
    drain(&events);
    (local, events, id)
}

#[test]
fn back_to_the_same_session_resumes_the_parked_route_with_no_open() {
    let (mut local, events, id) = parked_on_home(GEN);
    local.open(6, key(&local, "one"), None).unwrap();
    let back = drain(&events);
    assert_eq!(resumes(&back), [(id.clone(), 6, "pane.a".to_owned())]);
    assert!(closes(&back).is_empty() && opens(&back) == 0);
    // Nothing for the worker: no open, attach or issue request.
    assert!(local.stage.is_none(), "a catalog action is staged");
    let route = local.active.as_ref().unwrap();
    assert_eq!((route.id.as_str(), route.request), (id.as_str(), 6));
    assert_eq!(local.state.selected_pane.as_deref(), Some("pane.a"));
    assert_eq!(local.state.panes.len(), 2);
    assert_eq!(local.state.surface, Surface::Workspace);
}

#[test]
fn a_stream_without_126_is_closed_on_home_as_before() {
    let (mut local, events) = fixture();
    opened(&mut local, "one", 4, GEN, false);
    let id = local.active.as_ref().unwrap().id.clone();
    drain(&events);
    local.home_parking(5).unwrap();
    let home = drain(&events);
    assert_eq!(closes(&home), [(id, 4)]);
    assert!(parks(&home).is_empty());
    local.receive_catalog(catalog(GEN), false).unwrap();
    local.open(6, key(&local, "one"), None).unwrap();
    assert!(resumes(&drain(&events)).is_empty());
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}

#[test]
fn another_session_closes_the_parked_route_and_opens_as_before() {
    let (mut local, events, id) = parked_on_home(GEN);
    local.open(6, key(&local, "two"), None).unwrap();
    let back = drain(&events);
    assert!(resumes(&back).is_empty());
    assert_eq!(closes(&back), [(id, 4)]);
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}

#[test]
fn another_server_generation_closes_the_parked_route() {
    let (mut local, events, id) = parked_on_home(OTHER_GEN);
    local.open(6, key(&local, "one"), None).unwrap();
    let back = drain(&events);
    assert!(resumes(&back).is_empty());
    assert_eq!(closes(&back), [(id, 4)]);
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}

#[test]
fn a_parked_route_past_its_minute_is_closed_and_opened_as_before() {
    let (mut local, events, id) = parked_on_home(GEN);
    let parked = local.park.parked.as_mut().unwrap();
    parked.until = Instant::now();
    local.open(6, key(&local, "one"), None).unwrap();
    let back = drain(&events);
    assert!(resumes(&back).is_empty());
    assert_eq!(closes(&back), [(id, 4)]);
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
    assert_eq!(PARK, Duration::from_secs(60));
}

#[test]
fn a_refresh_closes_the_parked_route() {
    let (mut local, events, id) = parked_on_home(GEN);
    local.home(7).unwrap();
    assert_eq!(closes(&drain(&events)), [(id, 4)]);
    assert!(local.park.parked.is_none());
}

#[test]
fn back_asking_for_another_pane_closes_the_parked_route_and_opens_as_before() {
    let (mut local, events, id) = parked_on_home(GEN);
    local
        .open(6, key(&local, "one"), Some("pane.b".into()))
        .unwrap();
    let back = drain(&events);
    assert!(resumes(&back).is_empty());
    assert_eq!(closes(&back), [(id, 4)]);
    assert!(matches!(local.stage, Some(Stage::Open { .. })));
}
