#![allow(clippy::unwrap_used)]
//! Choosing another pane while the current one is scrolled up: the terminal
//! loop on a scripted stream that answers every request after a round trip,
//! at once (this Mac) and after 300 ms (another machine).
use super::super::*;
use super::harness::*;
use crate::tmux_snapshot::keys::Input;
use std::thread;

const ROUND_TRIPS: [u64; 2] = [0, 300];

fn start(round_trip: u64) -> Loop {
    Loop::start_with(Script {
        round_trip: Some(Duration::from_millis(round_trip)),
        ..Script::default()
    })
}
fn scroll_up(app: &mut Loop) -> u32 {
    app.send(Command::Input {
        request: 3,
        id: "left".into(),
        input_target: None,
        input: Input::Scroll(1),
    });
    app.until("scrolled up", |state| state.history_offset > 0)
        .history_offset
}
fn choose(app: &Loop, request: u64, pane: &str) {
    app.send(Command::Pane {
        request,
        id: pane.into(),
    });
}
fn chosen(state: &State, request: u64, pane: &str) -> bool {
    assert!(!state.input_target_rejected, "the choice was refused");
    state.request == request && state.selected_pane.as_deref() == Some(pane)
}

#[test]
fn another_pane_can_be_chosen_while_this_one_is_scrolled_up() {
    for round_trip in ROUND_TRIPS {
        let mut app = start(round_trip);
        scroll_up(&mut app);
        choose(&app, 4, "right");
        let state = app.until("the chosen pane takes input", |state| {
            chosen(state, 4, "right") && state.input_ready
        });
        assert_eq!(state.history_offset, 0);
    }
}

#[test]
fn the_pane_left_scrolled_up_keeps_its_place() {
    for round_trip in ROUND_TRIPS {
        let mut app = start(round_trip);
        let place = scroll_up(&mut app);
        choose(&app, 4, "right");
        app.until("the chosen pane takes input", |state| {
            chosen(state, 4, "right") && state.input_ready
        });
        choose(&app, 5, "left");
        app.until("back at the same place", |state| {
            chosen(state, 5, "left") && state.history_offset == place
        });
    }
}

#[test]
fn text_typed_after_the_choice_goes_only_to_the_chosen_pane() {
    for round_trip in ROUND_TRIPS {
        let mut app = start(round_trip);
        scroll_up(&mut app);
        choose(&app, 4, "right");
        let state = app.until("the chosen pane takes input", |state| {
            chosen(state, 4, "right") && state.input_ready
        });
        let target = state.input_targets.iter().find(|t| t.id == "right");
        app.send(Command::Input {
            request: 4,
            id: "right".into(),
            input_target: Some(target.unwrap().token.clone()),
            input: Input::Text("typed".into()),
        });
        let input = loop {
            let message = app.seen.recv_timeout(Duration::from_secs(5)).unwrap();
            if message["type"] == "input" {
                break message;
            }
        };
        assert_eq!(input["pane"], "right", "{input}");
        assert!(app.typed().is_empty(), "the text goes out once");
    }
}

/// A choice made while the one before it is still on its way.
#[test]
fn a_second_choice_right_after_the_first_is_followed() {
    for round_trip in ROUND_TRIPS {
        let mut app = start(round_trip);
        let place = scroll_up(&mut app);
        choose(&app, 4, "right");
        choose(&app, 5, "left");
        app.until("the pane chosen last is up", |state| {
            chosen(state, 5, "left") && state.history_offset == place
        });
    }
}

/// The time a second choice waits starts over with every pair of choices: a
/// pair made later, on the same stream, is followed too.
#[test]
fn a_second_choice_is_still_followed_long_after_an_earlier_one_waited() {
    let mut app = start(300);
    for request in [4, 6] {
        choose(&app, request, "right");
        choose(&app, request + 1, "left");
        app.until("the pane chosen last is up", |state| {
            chosen(state, request + 1, "left") && state.input_ready
        });
        // Longer than a second choice may wait.
        thread::sleep(Duration::from_millis(2_100));
    }
}

/// Keys typed after the choice wait `LEAVE_LIMIT` from the first one. The
/// longest a choice can take fits in it: the save gets no answer for its 3 s,
/// and then the choice takes its own time.
#[test]
fn a_choice_after_a_save_without_an_answer_fits_in_the_time_keys_wait() {
    let mut app = Loop::start_with(Script {
        round_trip: Some(Duration::from_millis(300)),
        save_trip: Some(Duration::from_secs(20)),
        ..Script::default()
    });
    scroll_up(&mut app);
    let started = Instant::now();
    choose(&app, 4, "right");
    app.until("the chosen pane takes input", |state| {
        chosen(state, 4, "right") && state.input_ready
    });
    let took = started.elapsed();
    let limit = crate::tmux_snapshot::pending_input::LEAVE_LIMIT;
    assert!(took > Duration::from_secs(3) && took < limit, "{took:?}");
}

/// Two quick scrolls: the second save has to wait, and a switch does not wait
/// for such a one (#1000). Is the pane still where it was left?
#[test]
fn a_pane_left_right_after_two_quick_scrolls_keeps_its_place() {
    for round_trip in ROUND_TRIPS {
        let mut app = start(round_trip);
        scroll_up(&mut app);
        let place = scroll_up(&mut app);
        choose(&app, 4, "right");
        app.until("the chosen pane takes input", |state| {
            chosen(state, 4, "right") && state.input_ready
        });
        choose(&app, 5, "left");
        let back = app.until("back, at some place", |state| {
            chosen(state, 5, "left") && (state.input_ready || state.history_offset > 0)
        });
        assert_eq!(back.history_offset, place, "round trip {round_trip} ms");
    }
}

/// The first choice is never answered: the second one waits for it only
/// briefly, and then replaces the stream.
#[test]
fn a_second_choice_does_not_wait_for_a_first_one_without_an_answer() {
    let mut app = Loop::start();
    choose(&app, 4, "right");
    thread::sleep(Duration::from_millis(100));
    let started = Instant::now();
    choose(&app, 5, "left");
    app.until("the stream is replaced", |state| {
        state.request == 5 && state.status == "Switching window…"
    });
    let took = started.elapsed();
    assert!(took < Duration::from_secs(3), "{took:?}");
}
