#![allow(clippy::unwrap_used)]
use super::*;

fn scope(server: &str) -> ServerScope {
    ServerScope {
        server_id: server.into(),
        generation: "let-go-tests".into(),
    }
}
#[test]
fn a_session_is_held_by_one_window_until_it_lets_go() {
    let (here, there) = (scope("here"), scope("there"));
    let held_here = hold(&here, "one").unwrap();
    assert!(held(&here, "one"));
    assert!(hold(&here, "one").is_none());
    // The same name on another server, or another session here, is free.
    assert!(!held(&there, "one") && !held(&here, "two"));
    let other = hold(&here, "two").unwrap();
    drop(held_here);
    assert!(!held(&here, "one") && held(&here, "two"));
    drop(other);
    assert!(hold(&here, "one").is_some());
}
/// An idle window sleeps until something happens: both ends of a hold wake it.
#[test]
fn a_sleeping_window_wakes_for_a_hold_and_for_its_end() {
    let (ready, started) = std::sync::mpsc::channel();
    let within = std::time::Duration::from_secs(20);
    std::thread::spawn(move || {
        let _listening = listen();
        ready.send(()).unwrap();
        while !held(&scope("sleeping"), "one") {
            std::thread::park();
        }
        ready.send(()).unwrap();
        while held(&scope("sleeping"), "one") {
            std::thread::park();
        }
        ready.send(()).unwrap();
    });
    started.recv().unwrap();
    let hold = hold(&scope("sleeping"), "one").unwrap();
    started.recv_timeout(within).unwrap();
    drop(hold);
    started.recv_timeout(within).unwrap();
}
#[test]
fn only_a_stream_of_something_else_is_another() {
    own_stream("gpui:mine");
    own_stream("gpui:my-other-window");
    assert!(!others(["gpui:mine", "gpui:my-other-window"].into_iter()));
    assert!(others(["gpui:mine", "opentui:7"].into_iter()));
    assert!(others(["gpui:another-mac"].into_iter()));
}
