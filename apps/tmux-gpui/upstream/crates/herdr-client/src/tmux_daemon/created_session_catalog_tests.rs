//! #1084: after a first session is created, the daemon can go on listing its
//! tmux server as offline for a moment. The catalog that finds the session
//! waits for it, and the create is sent once whatever happens.
use super::*;
use std::{
    io::{Read, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const LIVE: &str = "live-session.0123456789abcdef0123";
const OTHER: &str = "live-session.ffffffffffffffffffff";
/// What the daemon does after the create.
#[derive(Clone, Copy, Default)]
struct Script {
    /// Server lists that still say offline.
    offline: usize,
    /// Session lists with only a session of someone else.
    other: usize,
    /// Server lists, once online, that say offline again.
    flicker: Option<usize>,
}
#[derive(Default)]
struct Seen {
    creates: usize,
    lists: usize,
    sessions: usize,
}
struct Daemon {
    seen: Arc<Mutex<Seen>>,
    stop: Arc<AtomicBool>,
    server: Option<thread::JoinHandle<()>>,
    port: u16,
}
impl Daemon {
    fn start(script: Script) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (saw, stopped) = (seen.clone(), stop.clone());
        let server = thread::spawn(move || {
            while !stopped.load(Ordering::Acquire) {
                let Ok((mut socket, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(1));
                    continue;
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut head = Vec::new();
                let mut byte = [0];
                while !head.ends_with(b"\r\n\r\n") {
                    socket.read_exact(&mut byte).unwrap();
                    head.push(byte[0]);
                }
                let head = String::from_utf8(head).unwrap();
                let header = |name: &str| {
                    head.lines().find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case(name)
                            .then(|| value.trim().to_owned())
                    })
                };
                let mut seen = saw.lock().unwrap();
                let body = if head.starts_with("GET /identity ") {
                    identity()
                } else if head.starts_with("GET /api/v1/tmux-servers HTTP") {
                    servers(script, &mut seen)
                } else if head.starts_with("GET /api/v1/tmux-servers/") {
                    seen.sessions += 1;
                    let live = if seen.sessions > script.other {
                        LIVE
                    } else {
                        OTHER
                    };
                    serde_json::json!({"version":1,"server":server_scope(),"sessions":[{
                        "liveSessionId":live,"sessionName":"fixture",
                        "workspaceName":null,"paneCount":1
                    }]})
                } else {
                    assert!(head.starts_with("POST /api/v2/action/workspace.session.create "));
                    let length = header("content-length").unwrap().parse().unwrap();
                    let mut bytes = vec![0; length];
                    socket.read_exact(&mut bytes).unwrap();
                    seen.creates += 1;
                    seen.lists = 0;
                    serde_json::json!({"ok":true,"result":{
                        "operationId":header("x-tmux-ide-operation-id").unwrap(),
                        "daemonInstanceId":identity()["instanceId"],
                        "outcome":"created","fleetSessionId":"session.0123456789abcdef",
                        "workspaceName":"fixture","displayName":"Fixture","liveSessionId":LIVE
                    }})
                };
                drop(seen);
                socket.write_all(response(&body).as_bytes()).unwrap();
            }
        });
        Self {
            seen,
            stop,
            server: Some(server),
            port,
        }
    }
    fn stop(mut self) -> Seen {
        self.stop.store(true, Ordering::Release);
        self.server.take().unwrap().join().unwrap();
        std::mem::take(&mut *self.seen.lock().unwrap())
    }
}
fn servers(script: Script, seen: &mut Seen) -> serde_json::Value {
    seen.lists += 1;
    if seen.creates > 0 && seen.lists > script.offline && script.flicker != Some(seen.lists) {
        return registrations();
    }
    let mut list = registrations();
    list["servers"][0]["state"] = "offline".into();
    list["servers"][0]["generation"] = serde_json::Value::Null;
    list
}
/// Creates a session as the app does (question, create, catalog) with the
/// remembered server list on, and says how long the catalog took.
fn create_and_find(
    script: Script,
    cancel_after: Option<Duration>,
) -> (Result<FleetCatalog, Error>, Duration, Seen) {
    let mut outcome = None;
    cached(false, || {
        let daemon = Daemon::start(script);
        let sandbox = Sandbox::new();
        let local = Arc::new(LocalDaemon::discover(&sandbox.record(&value(daemon.port))).unwrap());
        let owner = owner::Owner::Local(local.clone());
        let cancelled = Arc::new(AtomicBool::new(false));
        let proof = local.prove_local_session_create(&cancelled).unwrap();
        let receipt = local
            .create_local_session(&proof, uuid::Uuid::new_v4(), "Fixture", &cancelled)
            .unwrap();
        if let Some(wait) = cancel_after {
            let cancelled = cancelled.clone();
            thread::spawn(move || {
                thread::sleep(wait);
                cancelled.store(true, Ordering::Release);
            });
        }
        let started = Instant::now();
        let result =
            owner.created_session_catalog(&proof, receipt.live_session_id.as_deref(), &cancelled);
        let took = started.elapsed();
        outcome = Some((result, took, daemon.stop()));
    });
    outcome.unwrap()
}
#[track_caller]
fn listed(result: Result<FleetCatalog, Error>) -> Vec<String> {
    result
        .unwrap()
        .sessions
        .into_iter()
        .flat_map(|group| group.sessions)
        .map(|session| session.live_session_id)
        .collect()
}

/// The list remembered from just before the create says offline.
#[test]
fn a_created_session_is_found_past_the_remembered_offline_list() {
    let (result, _, seen) = create_and_find(Script::default(), None);
    assert_eq!(listed(result), [LIVE]);
    assert_eq!(seen.creates, 1);
}

/// With a socket file left behind the daemon looks for an offline server at
/// most once a second.
#[test]
fn a_created_session_is_found_when_its_server_stays_offline_for_a_few_reads() {
    let script = Script {
        offline: 5,
        ..Script::default()
    };
    let (result, took, seen) = create_and_find(script, None);
    assert_eq!(listed(result), [LIVE]);
    assert_eq!(seen.creates, 1);
    assert!(took < Duration::from_secs(4), "{took:?}");
}

#[test]
fn another_session_that_is_listed_first_does_not_end_the_wait() {
    let script = Script {
        other: 3,
        ..Script::default()
    };
    let (result, _, seen) = create_and_find(script, None);
    assert_eq!(listed(result), [LIVE]);
    assert_eq!(seen.creates, 1);
}

/// The servers changed during a read that started from a fresh list.
#[test]
fn servers_that_change_during_the_wait_are_read_again() {
    let script = Script {
        offline: 2,
        flicker: Some(5),
        ..Script::default()
    };
    let (result, _, seen) = create_and_find(script, None);
    assert_eq!(listed(result), [LIVE]);
    assert_eq!(seen.creates, 1);
}

/// The wait ends. The caller gets the last list and decides.
#[test]
fn a_session_that_is_never_listed_ends_the_wait() {
    let script = Script {
        offline: usize::MAX,
        ..Script::default()
    };
    let (result, took, seen) = create_and_find(script, None);
    assert!(listed(result).is_empty());
    assert!(
        (Duration::from_millis(4500)..Duration::from_secs(8)).contains(&took),
        "{took:?}"
    );
    // One look every 250 ms, two lists each at most.
    assert!((10..=45).contains(&seen.lists), "{} lists", seen.lists);
    assert_eq!(seen.creates, 1);
}

#[test]
fn a_cancelled_wait_ends_at_once() {
    let script = Script {
        offline: usize::MAX,
        ..Script::default()
    };
    let (result, took, seen) = create_and_find(script, Some(Duration::from_millis(700)));
    assert!(matches!(result, Err(Error::Retired)), "{result:?}");
    assert!(took < Duration::from_secs(2), "{took:?}");
    assert!(seen.lists > 1, "it did not wait");
    assert_eq!(seen.creates, 1);
}
