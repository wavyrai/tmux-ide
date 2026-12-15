//! #977: the app never blocks input behind output. Keys and other commands go
//! out while the event queue is full, a slow consumer backpressures the socket
//! instead of ending the stream, and feedback (ACKs) waits for room.
use std::{
    io::Write,
    net::{TcpListener, TcpStream},
    thread,
    time::{Duration, Instant},
};

use crossbeam_channel::bounded;
use tungstenite::{
    Message, WebSocket,
    handshake::server::{Request, Response},
};

use super::super::*;
use super::liveness::{hold_open, peer};
use super::transport::{options, ready};

const WAIT: Duration = Duration::from_secs(3);
const CONTROL: &[u8] = br#"{"type":"authority-snapshot","snapshot":{}}"#;

fn command(kind: &str) -> Command {
    Command::from_json(format!(r#"{{"type":"{kind}"}}"#)).unwrap()
}

fn control(socket: &mut WebSocket<TcpStream>) {
    socket
        .send(Message::Text(
            String::from_utf8(CONTROL.to_vec()).unwrap().into(),
        ))
        .unwrap();
}

/// One unmasked server text frame carrying `CONTROL`.
fn control_frame() -> Vec<u8> {
    let mut frame = vec![0x81, u8::try_from(CONTROL.len()).unwrap()];
    frame.extend_from_slice(CONTROL);
    frame
}

/// The next client frame's type, or `None` if none arrived within `limit`.
fn next_type(socket: &mut WebSocket<TcpStream>, limit: Duration) -> Option<String> {
    socket.get_mut().set_read_timeout(Some(limit)).unwrap();
    loop {
        match socket.read() {
            Ok(Message::Text(text)) => {
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                return Some(value["type"].as_str().unwrap().to_owned());
            }
            Ok(_) => {}
            Err(_) => return None,
        }
    }
}

fn wait_for_full_queue(client: &PaneStream) {
    let deadline = Instant::now() + WAIT;
    while client.events().len() < 8 {
        assert!(Instant::now() < deadline, "the event queue never filled");
        thread::yield_now();
    }
}

fn drain_controls(client: &PaneStream, count: usize) {
    for index in 0..count {
        match client.events().recv_timeout(WAIT) {
            Ok(Event::Control(_)) => {}
            other => panic!("event {index}: {other:?}"),
        }
    }
}

/// A peer that holds `ready` back until the test says so.
#[allow(clippy::result_large_err)] // tungstenite callback signature fixes the error type.
fn accept_unready(listener: TcpListener) -> WebSocket<TcpStream> {
    let (stream, _) = listener.accept().unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.set_write_timeout(Some(WAIT)).unwrap();
    let mut socket = tungstenite::accept_hdr(stream, |_: &Request, mut response: Response| {
        let headers = response.headers_mut();
        headers.insert("Sec-WebSocket-Protocol", SUBPROTOCOL.parse().unwrap());
        Ok(response)
    })
    .unwrap();
    socket.read().unwrap();
    socket
}

#[test]
fn a_key_is_sent_while_the_event_queue_is_full() {
    let (seen_tx, seen_rx) = bounded(1);
    let (client, peer) = peer(None, move |socket| {
        for _ in 0..20 {
            control(socket);
        }
        seen_tx
            .send(next_type(socket, Duration::from_secs(1)))
            .unwrap();
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    client.try_send(command("input")).unwrap();
    let seen = seen_rx.recv_timeout(WAIT).unwrap();
    assert_eq!(
        seen.as_deref(),
        Some("input"),
        "the key waited behind the full event queue"
    );
    assert!(client.completion().is_empty());
    drain_controls(&client, 20);
    client.cancel();
    peer.join().unwrap();
}

/// Filter with `--skip slow_`: it pauses past the old 5 s event deadline.
#[test]
fn slow_a_stalled_consumer_backpressures_instead_of_ending_the_stream() {
    let (client, peer) = peer(None, |socket| {
        for _ in 0..20 {
            control(socket);
        }
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(5500));
    assert!(
        client.completion().is_empty(),
        "{:?}",
        client.completion().try_recv()
    );
    drain_controls(&client, 20);
    client.cancel();
    peer.join().unwrap();
}

/// A full backlog never leaves a begun frame behind: the fence on commands
/// is down while the worker waits for the consumer.
#[test]
fn a_full_backlog_still_finishes_a_begun_frame_so_commands_go_out() {
    let (resume_tx, resume_rx) = bounded(1);
    let (seen_tx, seen_rx) = bounded(1);
    let (client, peer) = peer(None, move |socket| {
        // More complete frames than the queue and backlog hold, then the start
        // of one more, all in the worker's first read.
        let mut bytes = Vec::new();
        for _ in 0..80 {
            bytes.extend(control_frame());
        }
        let tail = control_frame();
        bytes.extend_from_slice(&tail[..7]);
        socket.get_mut().write_all(&bytes).unwrap();
        resume_rx.recv_timeout(WAIT).unwrap();
        socket.get_mut().write_all(&tail[7..]).unwrap();
        seen_tx
            .send(next_type(socket, Duration::from_secs(1)))
            .unwrap();
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(50));
    client.try_send(command("presence")).unwrap();
    resume_tx.send(()).unwrap();
    assert_eq!(
        seen_rx.recv_timeout(WAIT).unwrap().as_deref(),
        Some("presence"),
        "the command stayed fenced behind a frame the worker stopped reading"
    );
    drain_controls(&client, 81);
    client.cancel();
    peer.join().unwrap();
}

/// A slow consumer stops the reads at the backlog bound: the rest stays in
/// TCP for the daemon's own pressure rules.
#[test]
fn a_full_backlog_stops_reading_the_socket() {
    let (client, peer) = peer(None, |socket| {
        for _ in 0..400 {
            control(socket);
        }
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(100));
    // Past the bound only what tungstenite had already read ahead, ending in
    // a begun frame (a few KiB of these short frames).
    let held = client.backlog();
    assert!(
        (worker::BACKLOG_EVENTS..=worker::BACKLOG_EVENTS + 128).contains(&held),
        "the worker held {held} events past the queue"
    );
    drain_controls(&client, 400);
    client.cancel();
    peer.join().unwrap();
}

/// Between frames a read never sits on the socket: the worker sleeps where a
/// key's bell wakes it.
#[test]
fn reads_between_frames_never_block_on_the_socket() {
    let (sent_tx, sent_rx) = bounded(1);
    let (go_tx, go_rx) = bounded(1);
    let (client, peer) = peer(None, move |socket| {
        go_rx.recv_timeout(WAIT).unwrap();
        for _ in 0..10 {
            control(socket);
            thread::sleep(Duration::from_millis(20));
        }
        sent_tx.send(()).unwrap();
        hold_open(socket);
    });
    // Counted from ready on: the handshake reads a non-blocking socket.
    let before = client.blocked_reads();
    go_tx.send(()).unwrap();
    sent_rx.recv_timeout(WAIT).unwrap();
    drain_controls(&client, 10);
    let blocked = client.blocked_reads() - before;
    assert_eq!(blocked, 0, "{blocked} reads waited on an empty socket");
    client.cancel();
    peer.join().unwrap();
}

/// Feedback waits for room instead of failing; keys go out ahead of it.
#[test]
fn feedback_waits_for_room_and_keys_go_first() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let options = options(listener.local_addr().unwrap().port());
    let (go_tx, go_rx) = bounded(1);
    let (seen_tx, seen_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept_unready(listener);
        go_rx.recv_timeout(WAIT).unwrap();
        socket.send(Message::Text(ready().into())).unwrap();
        let mut seen = Vec::new();
        while seen.len() < worker::FEEDBACK_LANE + 2 {
            seen.push(next_type(&mut socket, WAIT).unwrap());
        }
        seen_tx.send(seen).unwrap();
        hold_open(&mut socket);
    });
    let client = std::sync::Arc::new(PaneStream::spawn(options).unwrap());
    // Fenced until ready: the lane fills, and one more waits.
    for _ in 0..worker::FEEDBACK_LANE {
        client
            .send_feedback(command("terminal-delivery-ack"))
            .unwrap();
    }
    let waiting = {
        let client = std::sync::Arc::clone(&client);
        thread::spawn(move || client.send_feedback(command("terminal-delivery-ack")))
    };
    thread::sleep(Duration::from_millis(100));
    assert!(!waiting.is_finished(), "feedback did not wait for room");
    client.try_send(command("input")).unwrap();
    go_tx.send(()).unwrap();
    waiting.join().unwrap().unwrap();
    let seen = seen_rx.recv_timeout(WAIT).unwrap();
    assert_eq!(seen[0], "input", "a key waited behind feedback");
    assert!(seen[1..].iter().all(|kind| kind == "terminal-delivery-ack"));
    assert!(client.completion().is_empty());
    client.cancel();
    peer.join().unwrap();
}

/// Frames read ahead of a close reach the consumer before the close does.
#[test]
fn a_close_after_a_backlog_still_delivers_every_frame_first() {
    let (client, peer) = peer(None, |socket| {
        for _ in 0..40 {
            control(socket);
        }
        socket.close(None).unwrap();
        let _ = socket.flush();
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(50));
    drain_controls(&client, 40);
    let error = client.completion().recv_timeout(WAIT).unwrap();
    assert!(matches!(error, Error::Disconnected), "{error:?}");
    peer.join().unwrap();
}

/// A pane that never stops printing does not hold a key back. Each write
/// ends inside the next frame, so a read of whatever has arrived would
/// always leave a begun frame, and its fence on commands, behind it.
#[test]
fn a_key_goes_out_while_output_never_stops() {
    let (seen_tx, seen_rx) = bounded(1);
    let (client, peer) = peer(None, move |socket| {
        let frame = control_frame();
        let (head, tail) = frame.split_at(7);
        let mut next = tail.to_vec();
        next.extend_from_slice(head);
        socket.get_mut().write_all(head).unwrap();
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_millis(1)))
            .unwrap();
        let started = Instant::now();
        let seen = loop {
            if started.elapsed() > Duration::from_secs(2) {
                break None;
            }
            socket.get_mut().write_all(&next).unwrap();
            if let Ok(Message::Text(text)) = socket.read() {
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                break Some(value["type"].as_str().unwrap().to_owned());
            }
        };
        seen_tx.send(seen).unwrap();
        hold_open(socket);
    });
    let draining = {
        let events = client.events().clone();
        thread::spawn(move || while events.recv_timeout(Duration::from_secs(3)).is_ok() {})
    };
    thread::sleep(Duration::from_millis(100));
    client.try_send(command("input")).unwrap();
    assert_eq!(
        seen_rx.recv_timeout(WAIT).unwrap().as_deref(),
        Some("input"),
        "the key waited for the output to stop"
    );
    client.cancel();
    peer.join().unwrap();
    draining.join().unwrap();
}

/// A full input lane waits for room before it counts as a backlog: a key
/// sent while the worker is fenced goes out once the fence lifts.
#[test]
fn a_full_input_lane_waits_for_room() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let options = options(listener.local_addr().unwrap().port());
    let (go_tx, go_rx) = bounded(1);
    let (seen_tx, seen_rx) = bounded(1);
    let peer = thread::spawn(move || {
        let mut socket = accept_unready(listener);
        go_rx.recv_timeout(WAIT).unwrap();
        thread::sleep(Duration::from_millis(50));
        socket.send(Message::Text(ready().into())).unwrap();
        let mut seen = 0;
        while next_type(&mut socket, WAIT).as_deref() == Some("presence") {
            seen += 1;
            if seen == worker::INPUT_LANE + 1 {
                break;
            }
        }
        seen_tx.send(seen).unwrap();
        hold_open(&mut socket);
    });
    // Waits up to 3 s here, so the test does not time a 16 ms tick.
    worker::INPUT_WAIT_MS.with(|wait| wait.set(Some(3000)));
    let client = PaneStream::spawn(options).unwrap();
    // Fenced until ready: the lane fills.
    for _ in 0..worker::INPUT_LANE {
        client.try_send(command("presence")).unwrap();
    }
    go_tx.send(()).unwrap();
    let started = Instant::now();
    let sent = client.try_send(command("presence"));
    let waited = started.elapsed();
    assert!(sent.is_ok(), "a full input lane failed at once: {sent:?}");
    assert!(
        waited >= Duration::from_millis(40),
        "the send did not wait for room: {waited:?}"
    );
    assert_eq!(seen_rx.recv_timeout(WAIT).unwrap(), worker::INPUT_LANE + 1);
    client.cancel();
    peer.join().unwrap();
}

/// Frames already read reach the consumer when the peer ends the TCP stream
/// without a close frame.
#[test]
fn a_fin_without_a_close_still_delivers_every_frame_first() {
    let (done_tx, done_rx) = bounded::<()>(1);
    let (client, peer) = peer(None, move |socket| {
        for _ in 0..20 {
            control(socket);
        }
        socket
            .get_mut()
            .shutdown(std::net::Shutdown::Write)
            .unwrap();
        // Only the write half ends: the socket stays open until the test is done.
        let _ = done_rx.recv_timeout(WAIT);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(100));
    drain_controls(&client, 20);
    let error = client.completion().recv_timeout(WAIT).unwrap();
    assert!(
        matches!(
            &error,
            Error::WebSocket(inner) if matches!(
                inner.as_ref(),
                tungstenite::Error::Protocol(
                    tungstenite::error::ProtocolError::ResetWithoutClosingHandshake
                )
            )
        ),
        "{error:?}"
    );
    done_tx.send(()).unwrap();
    peer.join().unwrap();
}

/// Frames already read reach the consumer when the connection is reset.
#[test]
fn a_reset_still_delivers_every_frame_first() {
    let (sent_tx, sent_rx) = bounded::<()>(1);
    let (client, peer) = peer(None, move |socket| {
        for _ in 0..20 {
            control(socket);
        }
        // Dropped with the key unread in its receive buffer, the socket
        // resets the connection instead of closing it.
        sent_rx.recv_timeout(WAIT).unwrap();
        thread::sleep(Duration::from_millis(100));
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(50));
    client.try_send(command("presence")).unwrap();
    sent_tx.send(()).unwrap();
    peer.join().unwrap();
    thread::sleep(Duration::from_millis(100));
    drain_controls(&client, 20);
    let error = client.completion().recv_timeout(WAIT).unwrap();
    assert!(
        matches!(
            &error,
            Error::WebSocket(inner) if matches!(
                inner.as_ref(),
                tungstenite::Error::Io(io) if io.kind() == std::io::ErrorKind::ConnectionReset
            )
        ),
        "{error:?}"
    );
}

/// Large events stop the reads at the byte bound, long before the count
/// bound: the backlog never holds much more than BACKLOG_BYTES.
#[test]
fn large_events_stop_the_reads_at_the_byte_bound() {
    const FRAMES: usize = 80;
    const PAD: usize = 100 * 1024;
    let (client, peer) = peer(None, |socket| {
        let text = format!(
            r#"{{"type":"authority-snapshot","snapshot":{{"pad":"{}"}}}}"#,
            "x".repeat(PAD)
        );
        for _ in 0..FRAMES {
            socket.send(Message::Text(text.clone().into())).unwrap();
        }
        hold_open(socket);
    });
    wait_for_full_queue(&client);
    thread::sleep(Duration::from_millis(200));
    let held = client.backlog();
    let bound = worker::BACKLOG_BYTES / PAD + 1;
    assert!(
        held <= bound && bound < worker::BACKLOG_EVENTS,
        "the worker held {held} large events past the queue (byte bound {bound})"
    );
    drain_controls(&client, FRAMES);
    client.cancel();
    peer.join().unwrap();
}
