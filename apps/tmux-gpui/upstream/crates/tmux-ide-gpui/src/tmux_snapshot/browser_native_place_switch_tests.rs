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
fn a_switch_goes_at_once_when_the_newest_place_had_to_wait() {
    let took = switched_after(&[1, 1]);
    assert!(took < Duration::from_secs(1), "{took:?}");
}
#[test]
fn a_switch_that_waited_for_a_place_in_vain_is_not_refused() {
    let took = switched_after(&[1]);
    assert!(took >= Duration::from_secs(2), "{took:?}");
}
