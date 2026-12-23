#![allow(clippy::unwrap_used)]
//! #1022: the terminal loop fits a window to the app's size before it shows
//! it, on a scripted daemon stream on loopback. No daemon or tmux is started.
use super::super::*;
use super::harness::*;

fn width(state: &State) -> Option<u16> {
    state.frame.as_ref().map(|frame| frame.view().width())
}
/// Chooses a pane of another window, which tmux has at `cols` columns, and
/// returns what
/// the window shows first and the first state with the new window.
fn switch(app: &mut Loop, cols: u16, fits: bool) -> Vec<State> {
    app.send(Command::Pane {
        request: 4,
        id: "far".into(),
    });
    let mut seen = vec![app.until("the old window kept up", |state| state.retained_preview)];
    let script = Script {
        cols: Some(cols),
        grant_geometry: fits,
        ..Script::default()
    };
    let port = listen(&app.seen_tx, script);
    let catalog = State {
        request: 4,
        surface: Surface::Workspace,
        selected_session: Some(SESSION.into()),
        status: "Connecting terminal".into(),
        ..State::default()
    };
    let events = &app.events;
    events.send(Incoming::Catalog(Box::new(catalog))).unwrap();
    events
        .send(Incoming::Handoff(Event::Open {
            version: 1,
            id: ID.into(),
            request: 4,
            live_session_id: SESSION.into(),
            capability: Box::new(handoff(port)),
        }))
        .unwrap();
    // The first state that is not the old window's, whether it takes input
    // or not.
    seen.push(app.until("the new window", |state| {
        state.request == 4 && state.frame.is_some() && !state.retained_preview
    }));
    seen
}
fn asked(app: &Loop) -> Vec<(u64, u64)> {
    (app.seen.try_iter())
        .filter(|value| value["type"] == "viewport")
        .map(|value| {
            (
                value["cols"].as_u64().unwrap(),
                value["rows"].as_u64().unwrap(),
            )
        })
        .collect()
}

#[test]
fn a_window_tmux_had_at_another_size_is_shown_once_at_the_apps_size() {
    let mut app = Loop::start();
    app.send(fit());
    let states = switch(&mut app, 12, true);
    assert_eq!(width(&states[0]), Some(9), "the old window");
    assert_eq!(width(&states[1]), Some(9), "the new one was shown unfitted");
    // The app's own request; the view had not seen the window yet.
    assert_eq!(asked(&app), [(9, 2)]);
}
/// Another client holds the window: it shows as it is, after a moment.
#[test]
fn a_window_the_daemon_does_not_fit_is_shown_as_it_is() {
    let mut app = Loop::start();
    app.send(fit());
    let start = Instant::now();
    let states = switch(&mut app, 12, false);
    assert_eq!(width(&states[1]), Some(12));
    assert!(start.elapsed() < Duration::from_secs(2));
}
