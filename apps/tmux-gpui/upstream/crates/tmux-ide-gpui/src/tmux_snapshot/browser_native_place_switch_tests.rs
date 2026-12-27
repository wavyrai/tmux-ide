#![allow(clippy::unwrap_used)]
//! A switch right after scrolling (#1000): the terminal loop on a scripted
//! stream, with a catalog that never answers the saves of the reader's place.
use super::super::*;
use super::harness::*;
use crate::tmux_snapshot::keys::Input;

fn scroll(lines: i16) -> Command {
    Command::Input {
        request: 3,
        id: "left".into(),
        input_target: None,
        input: Input::Scroll(lines),
    }
}
/// How long until the daemon is asked to select pane `right`, after `steps`.
fn switched_after(steps: &[i16]) -> Duration {
    let mut app = Loop::start();
    for lines in steps {
        app.send(scroll(*lines));
    }
    app.until("scrolled", |state| state.history_offset > 0);
    app.send(scroll(0));
    app.until("live again", |state| {
        state.history_offset == 0 && state.input_ready
    });
    let started = Instant::now();
    app.send(Command::Pane {
        request: 4,
        id: "right".into(),
    });
    loop {
        let message = app.seen.recv_timeout(Duration::from_secs(5)).unwrap();
        if message["type"] == "semantic-intent" {
            assert!(message.to_string().contains("right"), "{message}");
            return started.elapsed();
        }
    }
}
#[test]
fn a_switch_from_the_newest_row_goes_at_once() {
    for steps in [&[1][..], &[1, 1]] {
        let took = switched_after(steps);
        assert!(took < Duration::from_secs(1), "{steps:?}: {took:?}");
    }
}
#[test]
fn leaving_a_place_waits_for_it_three_seconds_at_most() {
    let mut app = Loop::start();
    for _ in 0..3 {
        app.send(scroll(1));
    }
    app.until("scrolled", |state| state.history_offset > 0);
    let started = Instant::now();
    app.send(Command::Home { request: 4 });
    while app.homes.load(std::sync::atomic::Ordering::SeqCst) == 0 {
        assert!(started.elapsed() < Duration::from_secs(5), "never went");
        std::thread::sleep(Duration::from_millis(5));
    }
    let took = started.elapsed();
    let limit = Duration::from_secs(2)..Duration::from_millis(3500);
    assert!(limit.contains(&took), "{took:?}");
}
