#![allow(clippy::unwrap_used)]
//! #978: Home parks a capability 126 stream for a minute; Back to the same
//! session shows it again on the same socket, with no new stream. The loop on
//! a scripted daemon stream (`browser_native_loop_harness.rs`).
use super::harness::{self, GEN, ID, Loop, SESSION, Script, listen};
use super::*;
use serde_json::Value;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64},
};

/// What the loop asked its catalog for.
#[derive(Default)]
struct Asked {
    refreshes: usize,
    interrupted: usize,
}

/// The loop on one scripted 126 stream, input ready in the foreground.
fn start() -> (Loop, Arc<Mutex<Asked>>) {
    let (seen_tx, seen) = mpsc::channel();
    let port = listen(&seen_tx, Script::default());
    let (events, receiver) = mpsc::sync_channel(8);
    let asked = Arc::new(Mutex::new(Asked::default()));
    let record = asked.clone();
    let bridge = start_events(Default::default(), receiver, true, move || {
        move |command| {
            let mut asked = record.lock().unwrap();
            match command {
                Command::NativeTerminalRefresh { .. } => asked.refreshes += 1,
                Command::NativeTerminalInterrupted { .. } => asked.interrupted += 1,
                _ => {}
            }
            Ok(())
        }
    });
    events
        .send(Incoming::Catalog(Box::new(workspace(3))))
        .unwrap();
    let mut capability = harness::handoff(port);
    capability.many_pane = true;
    events
        .send(Incoming::Handoff(Event::Open {
            version: 1,
            id: ID.into(),
            request: 3,
            live_session_id: SESSION.into(),
            capability: Box::new(capability),
        }))
        .unwrap();
    let (open, _) = mpsc::channel();
    let mut app = Loop {
        bridge,
        seen,
        gate: Arc::new(AtomicBool::new(false)),
        open,
        events,
        seen_tx,
        passed_on: Arc::new(AtomicU64::new(0)),
        refreshes: Arc::new(AtomicU64::new(0)),
        owner_actions: Arc::new(AtomicU64::new(0)),
        homes: Default::default(),
    };
    app.until("input ready", |state| state.input_ready);
    (app, asked)
}
fn workspace(request: u64) -> State {
    State {
        request,
        surface: Surface::Workspace,
        selected_session: Some(SESSION.into()),
        ..State::default()
    }
}
/// The daemon's view, for up to `ms`: every frame the app sent.
fn sent(app: &Loop, ms: u64) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_millis(ms);
    let mut frames = Vec::new();
    while Instant::now() < deadline {
        if let Ok(frame) = app.seen.recv_timeout(Duration::from_millis(10)) {
            frames.push(frame);
        }
    }
    frames
}
fn told(frames: &[Value]) -> Vec<(String, String)> {
    let mut told: Vec<_> = (frames.iter())
        .filter(|frame| frame["type"] == "terminal-delivery-visibility")
        .map(|frame| {
            (
                frame["pane"].as_str().unwrap().to_owned(),
                frame["visibility"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    told.sort();
    told
}
fn both(state: &str) -> Vec<(String, String)> {
    vec![
        ("left".into(), state.into()),
        ("right".into(), state.into()),
    ]
}
/// Home, as the window and then the catalog send it: the loop passes the
/// window's Home on to the catalog, which answers with Home and a park.
/// Returns what the daemon saw meanwhile.
fn home(app: &Loop) -> Vec<Value> {
    app.send(Command::Home { request: 4 });
    let seen = sent(app, 300);
    app.events
        .send(Incoming::Catalog(Box::new(State {
            request: 4,
            surface: Surface::Home,
            ..State::default()
        })))
        .unwrap();
    app.events
        .send(Incoming::Handoff(Event::Park {
            id: ID.into(),
            request: 3,
        }))
        .unwrap();
    seen
}
/// Back to the session, as the catalog sends it.
fn back(app: &Loop, request: u64) {
    app.events
        .send(Incoming::Catalog(Box::new(workspace(request))))
        .unwrap();
    app.events
        .send(Incoming::Handoff(Event::Resume {
            id: ID.into(),
            request,
            live_session_id: SESSION.into(),
            generation: GEN.into(),
            pane: "left".into(),
        }))
        .unwrap();
}

#[test]
fn home_and_back_within_the_minute_shows_the_same_stream_again() {
    let (mut app, asked) = start();
    assert_eq!(told(&sent(&app, 200)), both("visible"));
    let parked = home(&app);
    assert_eq!(told(&parked), both("hidden"));
    assert!(
        parked
            .iter()
            .any(|f| f["type"] == "authority-release" && f["authority"] == "input"),
        "input is given up: {parked:?}"
    );
    back(&app, 5);
    let state = app.until("the session back with input", |state| {
        state.request == 5 && state.input_ready && state.frame.is_some()
    });
    assert_eq!(state.selected_session.as_deref(), Some(SESSION));
    let shown = sent(&app, 300);
    assert_eq!(told(&shown), both("visible"));
    // The same socket: nothing was reseeded or asked for again.
    assert!(
        !shown.iter().any(|f| f["type"] == "terminal.delivery.nack"),
        "{shown:?}"
    );
    let asked = asked.lock().unwrap();
    assert_eq!((asked.refreshes, asked.interrupted), (0, 0));
}

#[test]
fn another_open_retires_the_parked_stream() {
    let (app, asked) = start();
    sent(&app, 200);
    home(&app);
    app.reopen_session(5, "live-session.98765432109876543210");
    // The parked stream is gone: Back to it now asks for a new one.
    back(&app, 6);
    harness::wait("the catalog asked for the route again", || {
        asked.lock().unwrap().interrupted == 1
    });
}

#[test]
fn a_parked_route_the_catalog_closes_is_retired() {
    let (app, asked) = start();
    sent(&app, 200);
    home(&app);
    app.events
        .send(Incoming::Handoff(Event::Close {
            version: 1,
            id: ID.into(),
            request: 3,
        }))
        .unwrap();
    back(&app, 5);
    harness::wait("the catalog asked for the route again", || {
        asked.lock().unwrap().interrupted == 1
    });
}

/// The open route on a fresh scripted stream, for the parked slot's own
/// rules. `many_pane`: the stream offered 126.
fn route(many_pane: bool) -> (Active, mpsc::Receiver<Value>) {
    let (seen_tx, seen) = mpsc::channel();
    let port = listen(&seen_tx, Script::default());
    let mut capability = harness::handoff(port);
    capability.many_pane = many_pane;
    let issued = open::Issued {
        id: ID.into(),
        request: 3,
        session: SESSION.into(),
        capability,
    };
    let route = open::open(
        issued,
        &Default::default(),
        &Default::default(),
        (true, 0),
        0,
    )
    .ok()
    .unwrap();
    (route, seen)
}
fn parked_route(many_pane: bool) -> (Option<Parked>, bool) {
    let (route, _seen) = route(many_pane);
    let mut active = Some(route);
    let mut parked = None;
    let mut state = State::default();
    let done = park(&mut active, &mut parked, &mut state, &mut |_| Ok(()), 0);
    assert_eq!(active.is_none(), done);
    (parked, done)
}

#[test]
fn only_a_126_stream_is_parked() {
    let (parked, done) = parked_route(false);
    assert!(!done && parked.is_none());
    let (parked, done) = parked_route(true);
    assert!(done && parked.is_some());
}

#[test]
fn a_parked_stream_is_retired_when_its_minute_is_up() {
    let (mut parked, _) = parked_route(true);
    poll(&mut parked, PARK_MS - 1);
    assert!(parked.is_some(), "still within its minute");
    poll(&mut parked, PARK_MS);
    assert!(parked.is_none(), "its minute is up");
    assert_eq!(PARK_MS, 60_000);
}

#[test]
fn back_resumes_only_the_route_that_was_parked() {
    let (mut parked, _) = parked_route(true);
    assert!(resume(&mut parked, "another-route", 5, (true, 0), 1).is_none());
    assert!(parked.is_some(), "another route's Back leaves it parked");
    let route = resume(&mut parked, ID, 5, (true, 0), 1).unwrap();
    assert_eq!((route.request, route.input_epoch), (5, 5));
    assert!(!route.controller.parked());
    assert!(parked.is_none());
}
