//! The lane's end, through `take_events` with a real lane (review of #860,
//! item 4): a 2.9.28 daemon is asked again only after 10 minutes, and gets
//! nothing but identity proofs.
#![allow(clippy::unwrap_used)]
use super::{Lane, RemoteCopy};
use herdr_client::tmux_daemon::{CatalogSource, RemoteBridgeWorker};
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const INSTANCE: &str = "d9c81ebd-5785-45a3-9206-a2aa497d68fc";
const STARTED: &str = "2026-10-25T02:00:00Z";

/// A private daemon.json for a daemon of `version` on `port`.
fn record(dir: &tempfile::TempDir, port: u16, version: &str) -> CatalogSource {
    // The app reads a record only from a private directory.
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    // The app sends nothing to a record whose pid is gone: this process
    // stands in for the daemon.
    let record = json!({"pid":std::process::id(),"port":port,"protocolVersion":4,
        "productVersion":version,"instanceId":INSTANCE,"startedAt":STARTED,
        "bindHostname":"127.0.0.1","authToken":"fixture-private"});
    let path = dir.path().join("daemon.json");
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    CatalogSource::Local(path)
}

/// A daemon of `version` that answers every request with its identity and
/// records each request line.
fn daemon(version: &'static str) -> (tempfile::TempDir, CatalogSource, mpsc::Receiver<String>) {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let source = record(&dir, listener.local_addr().unwrap().port(), version);
    let identity =
        json!({"pid":std::process::id(),"ok":true,"protocolVersion":4,"productVersion":version,
        "instanceId":INSTANCE,"startedAt":STARTED})
        .to_string();
    let (seen, requests) = mpsc::channel();
    thread::spawn(move || {
        for socket in listener.incoming() {
            let Ok(mut socket) = socket else { return };
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let _ = seen.send(line.trim_end().to_owned());
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                    break;
                }
            }
            let _ = write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{identity}",
                identity.len()
            );
        }
    });
    (dir, source, requests)
}

/// Runs the lane to its end through `take_events`, as the UI tick does.
fn run_to_end(remote: &mut RemoteCopy, source: CatalogSource, now: Instant) {
    let worker = RemoteBridgeWorker::spawn(source, || {}).unwrap();
    remote.lane = Some(Lane {
        key: "local:fixture".into(),
        worker,
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while remote.lane.is_some() {
        assert!(remote.take_events(now).is_empty());
        assert!(Instant::now() < deadline, "the lane did not end");
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn a_2_9_28_daemon_is_asked_again_only_after_ten_minutes() {
    let now = Instant::now();
    let mut remote = RemoteCopy::default();
    let (_dir, source, requests) = daemon("2.9.28");
    run_to_end(&mut remote, source.clone(), now);
    assert_eq!(
        remote.retry,
        Some(("local:fixture".into(), now + Duration::from_secs(600), 0))
    );
    // Ended again, it still waits 10 minutes; nothing shows meanwhile.
    run_to_end(&mut remote, source, now);
    assert_eq!(
        remote.retry,
        Some(("local:fixture".into(), now + Duration::from_secs(600), 1))
    );
    assert_eq!(remote.due_at(), Some(now + Duration::from_secs(600)));
    assert_eq!(remote.offer(Some("s"), "a"), None);
    let seen: Vec<String> = requests.try_iter().collect();
    assert!(!seen.is_empty());
    assert!(
        seen.iter().all(|line| line.starts_with("GET /identity ")),
        "{seen:?}"
    );
}

#[test]
fn a_lane_that_fails_backs_off_from_two_seconds() {
    let now = Instant::now();
    let mut remote = RemoteCopy::default();
    // A record whose daemon is gone: nothing listens on its port.
    let dir = tempfile::tempdir().unwrap();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let gone = record(&dir, port, "2.9.29");
    run_to_end(&mut remote, gone.clone(), now);
    assert_eq!(
        remote.retry,
        Some(("local:fixture".into(), now + Duration::from_secs(2), 0))
    );
    run_to_end(&mut remote, gone, now);
    assert_eq!(
        remote.retry,
        Some(("local:fixture".into(), now + Duration::from_secs(4), 1))
    );
}
