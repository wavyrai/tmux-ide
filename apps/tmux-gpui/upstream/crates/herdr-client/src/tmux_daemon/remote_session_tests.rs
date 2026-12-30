#![allow(clippy::unwrap_used)]
use super::super::tests::Sandbox;
use super::*;
use std::{
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::OpenOptionsExt,
    sync::Mutex,
    thread,
};

const INSTANCE: &str = "d9c81ebd-5785-45a3-9206-a2aa497d68fc";
const LIVE: &str = "live-session.0123456789abcdef0123";
/// How the daemon answers the creation.
#[derive(Clone, Copy, PartialEq)]
enum Answer {
    Session,
    /// `ok: false` with this code.
    Refused(&'static str),
    Status(u16),
    /// As [`Self::Session`], with a server whose state this app does not know
    /// (#1190).
    BesideLaterServer,
    /// The session is made, and the connection drops before the answer.
    Dropped,
}
#[derive(Clone, Default)]
struct Seen {
    /// Method and path of every request, in order.
    requests: Arc<Mutex<Vec<String>>>,
    /// Operation ids of the sessions it made.
    made: Arc<Mutex<Vec<String>>>,
}
impl Seen {
    fn posts(&self) -> usize {
        let requests = self.requests.lock().unwrap();
        requests.iter().filter(|r| r.starts_with("POST ")).count()
    }
}
/// A daemon behind a forwarded port. It remembers creations by operation id.
struct Far {
    owner: Owner,
    route: Arc<crate::tmux_ssh::RemoteTransport>,
    seen: Seen,
    online: Arc<AtomicBool>,
    answer: Arc<Mutex<Answer>>,
    stop: Arc<AtomicBool>,
    thread: thread::JoinHandle<()>,
}
impl Far {
    /// `token` is what the app has for it; the daemon wants "fixture-token".
    fn start(token: &str, answer: Answer) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let identity = serde_json::json!({"ok":true,"pid":123,"protocolVersion":4,"productVersion":"2.9.33","instanceId":INSTANCE,"startedAt":"2026-10-25T02:00:00Z"});
        let mut daemon = identity.clone();
        daemon.as_object_mut().unwrap().remove("ok");
        daemon["port"] = 4111.into();
        daemon["bindHostname"] = "127.0.0.1".into();
        daemon["authToken"] = token.into();
        let descriptor = crate::tmux_ssh::RemoteDescriptor::parse(
            &serde_json::to_vec(&serde_json::json!({"version":1,"daemon":daemon})).unwrap(),
            None,
        )
        .unwrap();
        let seen = Seen::default();
        let online = Arc::new(AtomicBool::new(false));
        let answer = Arc::new(Mutex::new(answer));
        let stop = Arc::new(AtomicBool::new(false));
        let (log, there, how, stopped) =
            (seen.clone(), online.clone(), answer.clone(), stop.clone());
        let thread = thread::spawn(move || {
            while !stopped.load(Ordering::Acquire) {
                let Ok((mut socket, _)) = listener.accept() else {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                };
                socket.set_nonblocking(false).unwrap();
                let wait = Some(Duration::from_millis(100));
                socket.set_read_timeout(wait).unwrap();
                while !stopped.load(Ordering::Acquire)
                    && serve(&mut socket, &identity, &log, &there, &how, &stopped)
                {}
            }
        });
        let route = Arc::new(crate::tmux_ssh::RemoteTransport::fixture(port, descriptor).unwrap());
        Self {
            owner: Owner::Remote(route.clone()),
            route,
            seen,
            online,
            answer,
            stop,
            thread,
        }
    }
    fn request(&self) -> RemoteSessionRequest {
        RemoteSessionRequest {
            daemon: self.owner.catalog_identity(),
            operation_id: Uuid::new_v4(),
            display_name: " First ".into(),
            again: false,
        }
    }
    fn create(&self, request: &RemoteSessionRequest) -> Result<CreatedSession, Error> {
        self.owner
            .create_remote_session(request, &AtomicBool::new(false))
    }
    fn end(self) {
        self.stop.store(true, Ordering::Release);
        drop(self.owner);
        let Ok(route) = Arc::try_unwrap(self.route) else {
            panic!("route still retained")
        };
        route.shutdown_fixture().unwrap();
        self.thread.join().unwrap();
    }
}
/// One request on a kept connection; false once it is closed.
fn serve(
    socket: &mut std::net::TcpStream,
    identity: &serde_json::Value,
    seen: &Seen,
    online: &AtomicBool,
    answer: &Mutex<Answer>,
    stop: &AtomicBool,
) -> bool {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        match socket.read(&mut byte) {
            Ok(1) => head.push(byte[0]),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && head.is_empty() => {
                if stop.load(Ordering::Acquire) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    let head = String::from_utf8(head).unwrap();
    let lower = head.to_ascii_lowercase();
    let line = head.split(" HTTP/").next().unwrap().to_owned();
    seen.requests.lock().unwrap().push(line.clone());
    let owner = lower.contains("authorization: bearer fixture-token");
    let mut reply = |status: u16, body: String| {
        write!(
            socket,
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .is_ok()
    };
    if line == "GET /identity" {
        return reply(200, identity.to_string());
    }
    if !owner {
        return reply(401, "{}".into());
    }
    let running = online.load(Ordering::Acquire);
    let server = serde_json::json!({"serverId": format!("tmux-server.{}", "a".repeat(32)), "generation": INSTANCE});
    if line == "GET /api/v1/tmux-servers" {
        let mut entry = server;
        entry["state"] = "online".into();
        entry["label"] = "default".into();
        let mut servers = if running {
            vec![entry.clone()]
        } else {
            Vec::new()
        };
        if *answer.lock().unwrap() == Answer::BesideLaterServer {
            entry["state"] = crate::from_the_future::LATER.into();
            let mut off = entry.clone();
            off["serverId"] = format!("tmux-server.{}", "b".repeat(32)).into();
            off["state"] = "offline".into();
            off["generation"] = serde_json::Value::Null;
            servers = vec![entry, off];
        }
        return reply(
            200,
            serde_json::json!({"version":1,"servers":servers}).to_string(),
        );
    }
    assert_eq!(line, "POST /api/v2/action/workspace.session.create");
    let header = |name: &str| {
        (lower.lines())
            .find_map(|l| l.strip_prefix(name).map(|v| v.trim().to_owned()))
            .unwrap()
    };
    let mut body = vec![0; header("content-length:").parse().unwrap()];
    socket.read_exact(&mut body).unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["displayName"], "First");
    assert_eq!(body["expectedDaemonInstanceId"], INSTANCE);
    let operation = header("x-tmux-ide-operation-id:");
    let how = *answer.lock().unwrap();
    let mut reply = |status: u16, body: String| {
        write!(
            socket,
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .is_ok()
    };
    match how {
        Answer::Status(status) => return reply(status, "{}".into()),
        Answer::Refused(code) => {
            let no =
                serde_json::json!({"ok":false,"error":{"code":code,"message":"No\u{7} tmux here"}});
            return reply(200, no.to_string());
        }
        Answer::Session | Answer::BesideLaterServer | Answer::Dropped => {}
    }
    let mut made = seen.made.lock().unwrap();
    let outcome = if made.contains(&operation) {
        "replayed"
    } else {
        made.push(operation.clone());
        online.store(true, Ordering::Release);
        "created"
    };
    if how == Answer::Dropped {
        return false;
    }
    reply(200, serde_json::json!({"ok":true,"result":{"operationId":operation,"daemonInstanceId":INSTANCE,"outcome":outcome,"fleetSessionId":"session.0123456789abcdef","workspaceName":"first","displayName":"First","liveSessionId":LIVE}}).to_string())
}

#[test]
fn a_first_session_is_made_with_one_request_and_without_local_authority() {
    let far = Far::start("fixture-token", Answer::Session);
    let request = far.request();
    let created = far.create(&request).unwrap();
    assert_eq!(created.operation_id, request.operation_id.to_string());
    assert_eq!(created.live_session_id.as_deref(), Some(LIVE));
    assert_eq!(far.seen.posts(), 1);
    assert!(matches!(
        far.owner.local(),
        Err(Error::LocalAuthorityRequired)
    ));
    far.end();
}
/// It may be running: only a person who asks again gets another session.
#[test]
fn a_server_of_a_later_daemon_prevents_a_first_session() {
    let far = Far::start("fixture-token", Answer::BesideLaterServer);
    let mut request = far.request();
    assert!(matches!(far.create(&request), Err(Error::ResourceFormat)));
    assert_eq!(far.seen.posts(), 0);
    request.again = true;
    far.create(&request).unwrap();
    assert_eq!(far.seen.posts(), 1);
    far.end();
}
/// The daemon knows one right, its owner's token. Without it nothing but the
/// refused list was asked.
#[test]
fn a_machine_that_refuses_the_token_gets_no_creation_request() {
    let far = Far::start("another-token", Answer::Session);
    assert!(matches!(
        far.create(&far.request()),
        Err(Error::RequestStatus(401))
    ));
    let again = RemoteSessionRequest {
        again: true,
        ..far.request()
    };
    assert!(matches!(far.create(&again), Err(Error::RequestStatus(401))));
    assert_eq!(far.seen.posts(), 0);
    far.end();
}
#[test]
fn nothing_is_sent_when_a_server_runs_the_daemon_changed_or_it_was_cancelled() {
    let far = Far::start("fixture-token", Answer::Session);
    let mut other = far.request();
    other.daemon.instance_id = Uuid::new_v4().to_string();
    assert!(matches!(far.create(&other), Err(Error::IdentityChanged)));
    other.again = true;
    assert!(matches!(far.create(&other), Err(Error::IdentityChanged)));
    assert!(matches!(
        far.owner
            .create_remote_session(&far.request(), &AtomicBool::new(true)),
        Err(Error::Retired)
    ));
    far.online.store(true, Ordering::Release);
    assert!(matches!(
        far.create(&far.request()),
        Err(Error::ServerChanged)
    ));
    assert_eq!(far.seen.posts(), 0);
    far.end();
}
#[test]
fn a_drop_after_the_click_and_the_same_request_again_make_one_session() {
    let far = Far::start("fixture-token", Answer::Dropped);
    let mut request = far.request();
    assert!(matches!(
        far.create(&request),
        Err(Error::ActionUncertain { operation_id, .. }) if operation_id == request.operation_id
    ));
    // Not by itself: the server that runs now stops a request nobody repeated.
    assert_eq!(far.seen.posts(), 1);
    assert!(matches!(far.create(&request), Err(Error::ServerChanged)));
    *far.answer.lock().unwrap() = Answer::Session;
    request.again = true;
    let created = far.create(&request).unwrap();
    assert_eq!(created.outcome, super::super::CreateOutcome::Replayed);
    assert_eq!(far.seen.made.lock().unwrap().len(), 1);
    assert_eq!(far.seen.posts(), 2);
    far.end();
}
#[test]
fn a_refusal_is_told_apart_from_an_answer_that_is_not_known() {
    let far = Far::start("fixture-token", Answer::Refused("workspace_unavailable"));
    assert!(
        matches!(far.create(&far.request()), Err(Error::ActionRefused(why)) if why == "No tmux here")
    );
    // An older daemon: no such action, or a request it can't read.
    for how in [Answer::Status(404), Answer::Refused("validation_failed")] {
        *far.answer.lock().unwrap() = how;
        assert!(matches!(
            far.create(&far.request()),
            Err(Error::ActionUnknown)
        ));
    }
    *far.answer.lock().unwrap() = Answer::Status(403);
    assert!(matches!(
        far.create(&far.request()),
        Err(Error::RequestStatus(403))
    ));
    for how in [Answer::Status(500), Answer::Refused("internal")] {
        *far.answer.lock().unwrap() = how;
        assert!(matches!(
            far.create(&far.request()),
            Err(Error::ActionUncertain { .. })
        ));
    }
    far.end();
}
/// This Mac keeps its own proof: the other machines' way in is closed to it.
#[test]
fn a_local_daemon_is_refused() {
    let sandbox = Sandbox::new();
    let path = sandbox.0.join("daemon.json");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let record = serde_json::json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,"productVersion":"2.9.33","instanceId":INSTANCE,"startedAt":"2026-10-25T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-token"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let mut identity = record.clone();
    identity["ok"] = true.into();
    identity.as_object_mut().unwrap().remove("authToken");
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            socket.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        let body = identity.to_string();
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    });
    let owner = Owner::Local(Arc::new(
        super::super::LocalDaemon::discover(&path).unwrap(),
    ));
    server.join().unwrap();
    let request = RemoteSessionRequest {
        daemon: owner.catalog_identity(),
        operation_id: Uuid::new_v4(),
        display_name: "First".into(),
        again: false,
    };
    assert!(matches!(
        owner.create_remote_session(&request, &AtomicBool::new(false)),
        Err(Error::RemoteRouteRequired)
    ));
}
/// #1197: a refusal from the example the daemon's own tests read too.
#[test]
fn a_refusal_of_a_later_daemon_is_told_as_today() {
    crate::from_the_future::check_reader(("actions", "action refused"), "rust", |answer| {
        match refusal(answer.to_string().as_bytes())? {
            Error::ActionRefused(message) => {
                assert_eq!(answer["error"]["message"], message);
                Some(message)
            }
            error => panic!("{error}"),
        }
    });
}
