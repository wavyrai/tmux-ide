#![allow(clippy::unwrap_used)]
use super::{CHECK_EVERY, Forwarded, NOTICE_FOR, PortForwards, parse_port};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Instant;

#[derive(Clone, Default)]
struct Fake {
    local: u16,
    host: Option<&'static str>,
    remote: u16,
    unreachable: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
}
impl Forwarded for Fake {
    fn local_port(&self) -> u16 {
        self.local
    }
    fn local_address(&self) -> String {
        match &self.host {
            Some(host) => format!("{host}:{}", self.local),
            None => format!("localhost:{}", self.local),
        }
    }
    fn remote_port(&self) -> u16 {
        self.remote
    }
    fn reachable(&self) -> bool {
        !self.unreachable.load(Ordering::Acquire)
    }
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
    }
}

fn fake(local: u16, remote: u16) -> Fake {
    Fake {
        local,
        remote,
        ..Fake::default()
    }
}

/// Opens `forward` on `key` from pane `p1` of session `s`.
fn open(forwards: &mut PortForwards, key: &str, forward: &Fake, now: Instant) {
    let generation = forwards.begin(forward.remote, now).unwrap();
    forwards.opened(
        generation,
        key,
        Ok(Box::new(forward.clone())),
        "box",
        Some("s".into()),
        Some("p1".into()),
        now,
    );
}

#[test]
fn reads_only_a_plain_port_number() {
    assert_eq!(parse_port("3000"), Some(3000));
    assert_eq!(parse_port(" 5173 "), Some(5173));
    assert_eq!(parse_port("65535"), Some(65535));
    for text in [
        "",
        "0",
        "65536",
        "-1",
        "+80",
        "3000a",
        "localhost:3000",
        "8e3",
        "123456",
    ] {
        assert_eq!(parse_port(text), None, "{text}");
    }
}

#[test]
fn a_forward_shows_in_the_header_of_the_pane_it_started_from() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    open(&mut forwards, "ssh:box|", &fake(3000, 3000), now);
    assert_eq!(
        forwards.labels_for(Some("s"), "p1"),
        vec![(3000, "localhost:3000 → box:3000".to_owned())]
    );
    assert!(forwards.labels_for(Some("s"), "p2").is_empty());
    assert!(forwards.labels_for(Some("other"), "p1").is_empty());
    // The same number on the Mac: nothing to explain.
    assert_eq!(forwards.notice(now), None);
}

#[test]
fn the_header_names_the_address_the_forward_holds() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let v4_only = Fake {
        host: Some("127.0.0.1"),
        ..fake(3000, 3000)
    };
    open(&mut forwards, "ssh:box|", &v4_only, now);
    assert_eq!(
        forwards.labels_for(Some("s"), "p1"),
        vec![(3000, "127.0.0.1:3000 → box:3000".to_owned())]
    );
}

#[test]
fn a_taken_mac_port_is_named() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    open(&mut forwards, "ssh:box|", &fake(54012, 3000), now);
    assert_eq!(
        forwards.notice(now),
        Some("Port 3000 was taken; using 54012")
    );
    assert_eq!(forwards.notice(now + NOTICE_FOR), None);
}

#[test]
fn switching_machine_stops_every_forward_and_says_so() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let first = fake(3000, 3000);
    open(&mut forwards, "ssh:box|", &first, now);
    // Home, or a window between routes: kept.
    assert!(!forwards.sync(None, now));
    assert!(!forwards.sync(Some("ssh:box|"), now));
    assert_eq!(forwards.list().len(), 1);
    assert!(forwards.sync(Some("ssh:other|"), now));
    assert!(forwards.list().is_empty());
    assert!(first.closed.load(Ordering::Acquire));
    assert_eq!(forwards.notice(now), Some("Stopped forward to box:3000"));
    // The local machine is another machine too.
    let second = fake(5173, 5173);
    open(&mut forwards, "ssh:box|", &second, now);
    let third = fake(8080, 8080);
    open(&mut forwards, "ssh:box|", &third, now);
    assert!(forwards.sync(Some("local:/tmp/daemon.json"), now));
    assert!(second.closed.load(Ordering::Acquire) && third.closed.load(Ordering::Acquire));
    assert_eq!(
        forwards.notice(now),
        Some("Stopped 2 forwards: box:5173, box:8080")
    );
}

#[test]
fn an_unreachable_machine_stops_its_forward_and_says_so() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let forward = fake(3000, 3000);
    open(&mut forwards, "ssh:box|", &forward, now);
    forward.unreachable.store(true, Ordering::Release);
    assert!(forwards.sync(Some("ssh:box|"), now));
    assert!(forwards.list().is_empty());
    assert_eq!(
        forwards.notice(now),
        Some("Stopped forward: can't reach box")
    );
}

#[test]
fn stop_closes_one_forward() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let (a, b) = (fake(3000, 3000), fake(5173, 5173));
    open(&mut forwards, "ssh:box|", &a, now);
    open(&mut forwards, "ssh:box|", &b, now);
    assert!(forwards.stop(3000));
    assert!(a.closed.load(Ordering::Acquire) && !b.closed.load(Ordering::Acquire));
    assert!(!forwards.stop(3000));
    assert_eq!(
        forwards.list(),
        vec![(5173, "localhost:5173 → box:5173".to_owned())]
    );
}

#[test]
fn a_late_result_for_another_machine_is_closed() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let first = fake(3000, 3000);
    open(&mut forwards, "ssh:box|", &first, now);
    let late = fake(4000, 4000);
    let generation = forwards.begin(4000, now).unwrap();
    // The window switched while it was opening.
    forwards.sync(Some("ssh:other|"), now);
    forwards.opened(
        generation,
        "ssh:box|",
        Ok(Box::new(late.clone())),
        "box",
        None,
        None,
        now,
    );
    assert!(late.closed.load(Ordering::Acquire));
    assert!(forwards.list().is_empty());
}

#[test]
fn one_open_at_a_time_and_no_second_forward_of_a_port() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let generation = forwards.begin(3000, now).unwrap();
    assert_eq!(forwards.opening(), Some(3000));
    assert_eq!(forwards.begin(4000, now), None);
    forwards.opened(
        generation,
        "ssh:box|",
        Ok(Box::new(fake(3000, 3000))),
        "box",
        None,
        None,
        now,
    );
    assert_eq!(forwards.begin(3000, now), None);
    assert_eq!(forwards.notice(now), Some("Port 3000 is already forwarded"));
}

#[test]
fn a_failed_open_says_why() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    let generation = forwards.begin(3000, now).unwrap();
    forwards.opened(
        generation,
        "ssh:box|",
        Err("this machine's daemon doesn't offer port forwarding".into()),
        "box",
        None,
        None,
        now,
    );
    assert_eq!(
        forwards.notice(now),
        Some("Couldn't forward port 3000: this machine's daemon doesn't offer port forwarding")
    );
    assert_eq!(forwards.opening(), None);
}

#[test]
fn dropping_the_window_closes_every_forward() {
    let now = Instant::now();
    let forward = fake(3000, 3000);
    {
        let mut forwards = PortForwards::default();
        open(&mut forwards, "ssh:box|", &forward, now);
    }
    assert!(forward.closed.load(Ordering::Acquire));
}

#[test]
fn wakes_to_check_while_forwards_exist() {
    let now = Instant::now();
    let mut forwards = PortForwards::default();
    assert_eq!(forwards.due_at(), None);
    open(&mut forwards, "ssh:box|", &fake(3000, 3000), now);
    forwards.sync(Some("ssh:box|"), now);
    assert_eq!(forwards.due_at(), Some(now + CHECK_EVERY));
}

/// A stop notice takes the status slot while the status has nothing else to
/// say, and the tick wakes for it and for the forwards.
#[gpui::test]
fn the_status_line_says_a_forward_stopped(cx: &mut gpui::TestAppContext) {
    let (sender, _receiver) = std::sync::mpsc::sync_channel(8);
    let (view, cx) = cx.add_window_view(|window, cx| {
        super::super::fit_test_support::fixture_view(
            window,
            cx,
            sender,
            7,
            super::super::browser::State {
                request: 7,
                surface: super::super::browser::Surface::Workspace,
                input_ready: true,
                status: "Connected".into(),
                ..Default::default()
            },
        )
    });
    view.update(cx, |view, cx| {
        let now = cx.background_executor().now();
        view.window_size = Default::default();
        let forward = fake(3000, 3000);
        open(&mut view.port_forwards, "ssh:box|", &forward, now);
        assert_eq!(view.status_or_window_size_notice(now), "Connected");
        assert!(view.port_forwards.sync(Some("ssh:other|"), now));
        assert_eq!(
            view.status_or_window_size_notice(now),
            "Stopped forward to box:3000"
        );
        assert_eq!(
            view.status_or_window_size_notice(now + NOTICE_FOR),
            "Connected"
        );
        match view.tick_next(now) {
            super::super::browser_tick::Next::At(at) => assert!(at <= now + NOTICE_FOR),
            other => panic!("no wake for the notice: {other:?}"),
        }
    });
}
