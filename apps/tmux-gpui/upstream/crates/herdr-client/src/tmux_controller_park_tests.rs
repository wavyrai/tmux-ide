#![allow(clippy::unwrap_used)]
//! #978: Home parks a capability 126 stream: every pane is hidden and input is
//! given up, on the same socket. Back shows the window again on it.
use super::super::tests::{TOKEN, fixture};
use super::*;
use serde_json::{Value, json};
use std::time::Duration;

const GENERATION: &str = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";

/// Every frame the peer saw until it went quiet, answered one by one.
fn frames(
    observed: &std::sync::mpsc::Receiver<Value>,
    response: &std::sync::mpsc::Sender<Value>,
) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = observed.recv_timeout(Duration::from_millis(300)) {
        response
            .send(json!({"type":"authority-snapshot","snapshot":super::super::tests::authority()}))
            .unwrap();
        frames.push(frame);
    }
    frames
}
fn visibility(frames: &[Value]) -> Vec<(String, String)> {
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
fn kinds(frames: &[Value]) -> Vec<String> {
    (frames.iter())
        .map(|frame| {
            let kind = frame["type"].as_str().unwrap();
            match frame.get("authority").and_then(Value::as_str) {
                Some(authority) => format!("{kind}:{authority}"),
                None => match frame.get("state").and_then(Value::as_str) {
                    Some(state) => format!("{kind}:{state}"),
                    None => kind.to_owned(),
                },
            }
        })
        .collect()
}
/// One window holds both panes, both seeded and on screen, on a 126 stream.
fn on_screen() -> (
    Controller,
    std::sync::mpsc::Receiver<Value>,
    std::sync::mpsc::Sender<Value>,
    std::thread::JoinHandle<()>,
) {
    let (mut c, observed, response, peer) = fixture();
    c.visibility.many_pane = true;
    c.session.push_negotiated("left", GENERATION, TOKEN);
    c.session.push_negotiated("right", GENERATION, TOKEN);
    c.poll(1).unwrap();
    assert_eq!(
        visibility(&frames(&observed, &response)),
        [
            ("left".into(), "visible".into()),
            ("right".into(), "visible".into())
        ]
    );
    (c, observed, response, peer)
}

#[test]
fn a_parked_stream_hides_every_pane_and_gives_input_up() {
    let (mut c, observed, response, _peer) = on_screen();
    c.park(2).unwrap();
    assert!(c.parked());
    let seen = frames(&observed, &response);
    assert_eq!(
        visibility(&seen),
        [
            ("left".into(), "hidden".into()),
            ("right".into(), "hidden".into())
        ]
    );
    let kinds = kinds(&seen);
    assert_eq!(
        kinds[..3],
        [
            "presence:background",
            "authority-release:input",
            "authority-release:geometry"
        ]
    );
    assert!(!c.input_ready());
    // Polls while parked tell the daemon nothing more.
    c.poll(3).unwrap();
    assert!(frames(&observed, &response).is_empty());
}

#[test]
fn back_shows_the_window_again_on_the_same_socket() {
    let (mut c, observed, response, _peer) = on_screen();
    c.park(2).unwrap();
    frames(&observed, &response);
    c.unpark(true, 0, 3).unwrap();
    assert!(!c.parked());
    let seen = frames(&observed, &response);
    assert_eq!(
        visibility(&seen),
        [
            ("left".into(), "visible".into()),
            ("right".into(), "visible".into())
        ]
    );
    // Focus is told again once the releases are answered (the fixture's
    // peer never answers them).
    assert_eq!(c.desired_presence, Some((true, 0)));
    // The window shown again waits for its fresh state, as any window does.
    assert!(c.reveal_hold());
    // A later focus change at the same revision is no news.
    c.presence(true, 0, 4).unwrap();
    assert!(frames(&observed, &response).is_empty());
}
