#![allow(clippy::unwrap_used)]
use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

const CAPABILITY: &str = "POST /api/v2/capabilities?uploads=1 ";
const UPLOAD: &str = "POST /api/v2/uploads ";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n fixture bytes";

/// One request the fake daemon read, other than an identity proof.
#[derive(Clone, Debug)]
struct Seen {
    line: String,
    head: String,
    body: Vec<u8>,
}
impl Seen {
    /// Every value of the header `name` (lowercase), in order.
    fn header(&self, name: &str) -> Vec<String> {
        self.head
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .filter(|(key, _)| key.trim().eq_ignore_ascii_case(name))
            .map(|(_, value)| value.trim().to_owned())
            .collect()
    }
}

type Answer = dyn Fn(&[u8]) -> (u16, Value) + Send + Sync;

/// A fake daemon on a local record: proves its identity, answers the
/// capability request with `offer` under `uploads` (none when null), and an
/// upload with what `answer` returns for its body.
struct Daemon {
    _sandbox: super::super::tests::Sandbox,
    source: CatalogSource,
    seen: Arc<Mutex<Vec<Seen>>>,
    stop: Arc<AtomicBool>,
}
impl Drop for Daemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}
impl Daemon {
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
    fn count(&self, prefix: &str) -> usize {
        self.seen()
            .iter()
            .filter(|s| s.line.starts_with(prefix))
            .count()
    }
}

fn offer() -> Value {
    json!({"version":1,"path":"/api/v2/uploads","maxBytes":MAX_UPLOAD_BYTES})
}

fn fake_daemon(
    offer: Value,
    answer: impl Fn(&[u8]) -> (u16, Value) + Send + Sync + 'static,
) -> Daemon {
    let sandbox = super::super::tests::Sandbox::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = sandbox.0.join("daemon.json");
    let record = json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,
        "productVersion":"2.9.31","instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt":"2026-12-07T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-private"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let identity = json!({"pid":123,"ok":true,"protocolVersion":4,"productVersion":"2.9.31",
        "instanceId":record["instanceId"],"startedAt":record["startedAt"]});
    let mut capabilities =
        json!({"status":"ok","capabilities":{"portForward":{"version":1,"path":"/api/v2/port"}}});
    if !offer.is_null() {
        capabilities["capabilities"]["uploads"] = offer;
    }
    let seen = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let answer: Arc<Answer> = Arc::new(answer);
    let (stopped, log) = (stop.clone(), seen.clone());
    listener.set_nonblocking(true).unwrap();
    thread::spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            let Ok((socket, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            socket.set_nonblocking(false).unwrap();
            let (identity, capabilities, log, answer) = (
                identity.clone(),
                capabilities.clone(),
                log.clone(),
                answer.clone(),
            );
            thread::spawn(move || serve(socket, &identity, &capabilities, &log, &*answer));
        }
    });
    Daemon {
        _sandbox: sandbox,
        source: CatalogSource::Local(path),
        seen,
        stop,
    }
}

fn read_request(socket: &mut TcpStream) -> Option<Seen> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).ok()?;
        head.push(byte[0]);
    }
    let head = String::from_utf8(head).unwrap();
    let mut seen = Seen {
        line: head.lines().next().unwrap_or_default().to_owned(),
        head,
        body: Vec::new(),
    };
    let length = seen
        .header("content-length")
        .first()
        .map_or(0, |n| n.parse::<usize>().unwrap());
    seen.body = vec![0; length];
    socket.read_exact(&mut seen.body).ok()?;
    Some(seen)
}

fn respond(socket: &mut TcpStream, status: u16, body: &Value) {
    let body = body.to_string();
    let _ = write!(
        socket,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
}

fn serve(
    mut socket: TcpStream,
    identity: &Value,
    capabilities: &Value,
    log: &Mutex<Vec<Seen>>,
    answer: &Answer,
) {
    socket
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    while let Some(seen) = read_request(&mut socket) {
        if seen.line.starts_with("GET /identity ") {
            respond(&mut socket, 200, identity);
            continue;
        }
        log.lock().unwrap().push(seen.clone());
        if seen.line.starts_with(CAPABILITY) {
            respond(&mut socket, 200, capabilities);
        } else if seen.line.starts_with(UPLOAD) {
            let (status, body) = answer(&seen.body);
            respond(&mut socket, status, &body);
        } else {
            respond(&mut socket, 404, &json!({}));
        }
    }
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What a current daemon answers for `bytes`.
fn stored(bytes: &[u8]) -> Value {
    let id = sha(bytes);
    json!({"status":"ok","upload":{"id":id,"path":format!("/home/dev/.local/state/tmux-ide/uploads/{id}.png"),
        "bytes":bytes.len(),"type":"image/png"}})
}

/// A daemon that stores the upload but answers with `edit` applied.
fn answering(edit: impl Fn(&mut Value, &[u8]) + Send + Sync + 'static) -> Daemon {
    fake_daemon(offer(), move |body| {
        let mut answer = stored(body);
        edit(&mut answer, body);
        (200, answer)
    })
}

#[test]
fn an_upload_asks_the_capability_once_then_posts_the_raw_bytes() {
    let daemon = fake_daemon(offer(), |body| (200, stored(body)));
    let uploaded = upload_bytes(&daemon.source, PNG, Some("png")).unwrap();
    let id = sha(PNG);
    assert_eq!(
        uploaded,
        Uploaded {
            id: id.clone(),
            path: format!("/home/dev/.local/state/tmux-ide/uploads/{id}.png"),
            bytes: PNG.len() as u64,
            mime: "image/png".into(),
        }
    );
    let seen = daemon.seen();
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert!(seen[0].line.starts_with(CAPABILITY), "{}", seen[0].line);
    assert_eq!(seen[0].body, b"{}");
    assert_eq!(seen[0].header("content-type"), ["application/json"]);
    assert!(seen[1].line.starts_with(UPLOAD), "{}", seen[1].line);
    assert_eq!(seen[1].body, PNG);
    assert_eq!(seen[1].header("content-type"), ["application/octet-stream"]);
    assert_eq!(seen[1].header("x-tmux-ide-upload-extension"), ["png"]);
    assert_eq!(seen[1].header("authorization"), ["Bearer fixture-private"]);
}

#[test]
fn an_invalid_extension_is_left_out_not_sent() {
    for extension in ["", "MD", "tar.gz", "a/b", "x\r\ny", "abcdefghijklmnopq"] {
        let daemon = fake_daemon(offer(), |body| (200, stored(body)));
        upload_bytes(&daemon.source, PNG, Some(extension)).unwrap();
        let seen = daemon.seen();
        assert_eq!(seen.len(), 2, "{extension:?}");
        assert!(
            seen[1].header("x-tmux-ide-upload-extension").is_empty(),
            "{extension:?}"
        );
    }
    let daemon = fake_daemon(offer(), |body| (200, stored(body)));
    upload_bytes(&daemon.source, b"# notes\n", None).unwrap();
    assert!(
        daemon.seen()[1]
            .header("x-tmux-ide-upload-extension")
            .is_empty()
    );
}

#[test]
fn an_older_daemon_gets_no_upload_request() {
    for offer in [
        Value::Null,
        json!({"version":2,"path":"/api/v2/uploads","maxBytes":1024}),
        json!({"version":1,"path":"/api/v2/elsewhere","maxBytes":1024}),
        json!({"version":1,"path":"/api/v2/uploads"}),
    ] {
        let daemon = fake_daemon(offer.clone(), |body| (200, stored(body)));
        let error = upload_bytes(&daemon.source, PNG, Some("png")).unwrap_err();
        assert!(
            matches!(error, UploadError::Unsupported),
            "{offer}: {error:?}"
        );
        assert_eq!(daemon.count(CAPABILITY), 1, "{offer}");
        assert_eq!(daemon.count(UPLOAD), 0, "{offer}");
    }
}

#[test]
fn empty_and_oversized_bytes_send_no_request_at_all() {
    let daemon = fake_daemon(offer(), |body| (200, stored(body)));
    assert!(matches!(
        upload_bytes(&daemon.source, b"", Some("png")),
        Err(UploadError::Empty)
    ));
    let big = vec![7u8; MAX_UPLOAD_BYTES + 1];
    let error = upload_bytes(&daemon.source, &big, Some("png")).unwrap_err();
    assert!(
        matches!(
            error,
            UploadError::TooLarge { bytes, max }
                if bytes == big.len() as u64 && max == MAX_UPLOAD_BYTES as u64
        ),
        "{error:?}"
    );
    assert!(daemon.seen().is_empty(), "{:?}", daemon.seen());
}

#[test]
fn the_daemons_smaller_cap_refuses_before_the_upload() {
    let daemon = fake_daemon(
        json!({"version":1,"path":"/api/v2/uploads","maxBytes":8}),
        |body| (200, stored(body)),
    );
    let error = upload_bytes(&daemon.source, PNG, Some("png")).unwrap_err();
    assert!(
        matches!(error, UploadError::TooLarge { bytes, max: 8 } if bytes == PNG.len() as u64),
        "{error:?}"
    );
    assert_eq!(daemon.count(CAPABILITY), 1);
    assert_eq!(daemon.count(UPLOAD), 0);
}

#[test]
fn a_413_is_too_large_and_other_statuses_are_refused() {
    let daemon = fake_daemon(offer(), |_| (413, json!({"status":"error"})));
    let error = upload_bytes(&daemon.source, PNG, Some("png")).unwrap_err();
    assert!(
        matches!(error, UploadError::TooLarge { bytes, .. } if bytes == PNG.len() as u64),
        "{error:?}"
    );
    for status in [400, 401, 403, 503] {
        let daemon = fake_daemon(offer(), move |_| (status, json!({"status":"error"})));
        let error = upload_bytes(&daemon.source, PNG, Some("png")).unwrap_err();
        assert!(
            matches!(error, UploadError::Refused(s) if s == status),
            "{status}: {error:?}"
        );
    }
}

#[test]
fn an_answer_that_fails_validation_is_malformed() {
    type Edit = fn(&mut Value, &[u8]);
    let id = sha(PNG);
    let cases: [(&str, Edit); 16] = [
        ("status", |v, _| v["status"] = "error".into()),
        ("id not the file's", |v, _| {
            v["upload"]["id"] = sha(b"other").into()
        }),
        ("sha of other bytes", |v, _| {
            let other = sha(b"other");
            v["upload"]["id"] = other.clone().into();
            v["upload"]["path"] = format!("/state/uploads/{other}.png").into();
        }),
        ("uppercase id", |v, b| {
            let upper = sha(b).to_uppercase();
            v["upload"]["id"] = upper.clone().into();
            v["upload"]["path"] = format!("/state/uploads/{upper}.png").into();
        }),
        ("bytes", |v, b| v["upload"]["bytes"] = (b.len() + 1).into()),
        ("relative path", |v, b| {
            v["upload"]["path"] = format!("uploads/{}.png", sha(b)).into()
        }),
        ("newline in path", |v, b| {
            v["upload"]["path"] = format!("/state/x\n/{}.png", sha(b)).into()
        }),
        ("escape in path", |v, b| {
            v["upload"]["path"] = format!("/state/\x1b[2J/{}.png", sha(b)).into()
        }),
        ("C1 control (CSI) in path", |v, b| {
            v["upload"]["path"] = format!("/state/\u{9b}2J/{}.png", sha(b)).into()
        }),
        ("nul in path", |v, b| {
            v["upload"]["path"] = format!("/state/\0/{}.png", sha(b)).into()
        }),
        ("long path", |v, b| {
            v["upload"]["path"] = format!("/{}/{}.png", "a".repeat(4096), sha(b)).into()
        }),
        ("other file name", |v, _| {
            v["upload"]["path"] = "/state/uploads/notes.png".into()
        }),
        ("file name without extension", |v, b| {
            v["upload"]["path"] = format!("/state/uploads/{}", sha(b)).into()
        }),
        ("bad extension", |v, b| {
            v["upload"]["path"] = format!("/state/uploads/{}.p;ng", sha(b)).into()
        }),
        ("missing type", |v, _| {
            v["upload"].as_object_mut().unwrap().remove("type");
        }),
        ("missing upload", |v, _| {
            v.as_object_mut().unwrap().remove("upload");
        }),
    ];
    for (name, edit) in cases {
        let daemon = answering(edit);
        let error = upload_bytes(&daemon.source, PNG, Some("png")).unwrap_err();
        assert!(matches!(error, UploadError::Malformed), "{name}: {error:?}");
        assert_eq!(daemon.count(UPLOAD), 1, "{name}");
    }
    // Every known type, and a path in a directory with a space, pass.
    for mime in [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "application/octet-stream",
    ] {
        let daemon = answering(move |v, b| {
            v["upload"]["type"] = mime.into();
            v["upload"]["path"] =
                format!("/Users/dev/Library/Application Support/u/{}.md", sha(b)).into();
        });
        let uploaded = upload_bytes(&daemon.source, PNG, Some("md")).unwrap();
        assert_eq!(
            (uploaded.id.as_str(), uploaded.mime.as_str()),
            (id.as_str(), mime)
        );
    }
}

#[test]
fn the_upload_timeout_grows_with_the_size_up_to_a_ceiling() {
    assert_eq!(upload_timeout(1), Duration::from_secs(16));
    assert_eq!(upload_timeout(256 << 10), Duration::from_secs(16));
    assert_eq!(upload_timeout((256 << 10) + 1), Duration::from_secs(17));
    assert_eq!(upload_timeout(MAX_UPLOAD_BYTES), Duration::from_secs(143));
    assert_eq!(upload_timeout(usize::MAX), Duration::from_secs(180));
}

/// A daemon that takes longer than the ordinary 2.5 s post bound to store an
/// upload still answers it: the upload uses its own, longer timeout.
#[test]
fn a_slow_daemon_outlasts_the_ordinary_post_timeout() {
    let daemon = fake_daemon(offer(), |body| {
        thread::sleep(Duration::from_millis(3500));
        (200, stored(body))
    });
    assert_eq!(
        upload_bytes(&daemon.source, PNG, Some("png")).unwrap().id,
        sha(PNG)
    );
}

/// The SSH route's post: a caller's Content-Type replaces the JSON default,
/// and a caller without one still sends JSON.
#[test]
fn the_ssh_post_sends_one_content_type() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let identity = json!({"ok":true,"pid":123,"protocolVersion":4,"productVersion":"2.9.31",
        "instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc","startedAt":"2026-12-07T02:00:00Z"});
    let mut daemon = identity.clone();
    daemon.as_object_mut().unwrap().remove("ok");
    daemon["port"] = 4111.into();
    daemon["bindHostname"] = "127.0.0.1".into();
    daemon["authToken"] = "secret-fixture".into();
    let descriptor = crate::tmux_ssh::RemoteDescriptor::parse(
        &serde_json::to_vec(&json!({"version":1,"daemon":daemon})).unwrap(),
        None,
    )
    .unwrap();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut posts = Vec::new();
        while let Some(seen) = read_request(&mut socket) {
            if seen.line.starts_with("GET /identity ") {
                respond(&mut socket, 200, &identity);
                continue;
            }
            respond(&mut socket, 200, &json!({}));
            posts.push(seen);
            if posts.len() == 2 {
                break;
            }
        }
        posts
    });
    let connection = crate::tmux_ssh::VerifiedConnection::connect(port, descriptor).unwrap();
    let timeout = Duration::from_secs(5);
    connection
        .post_resource(
            "api/v2/uploads",
            PNG,
            &[("content-type", "application/octet-stream")],
            timeout,
        )
        .unwrap();
    connection
        .post_resource("api/v2/capabilities?uploads=1", b"{}", &[], timeout)
        .unwrap();
    let posts = server.join().unwrap();
    assert_eq!(
        posts[0].header("content-type"),
        ["application/octet-stream"]
    );
    assert_eq!(posts[0].body, PNG);
    assert_eq!(posts[1].header("content-type"), ["application/json"]);
}
/// #1197: the offer from the example the daemon's own tests read too.
#[test]
fn a_later_daemon_offers_uploads_as_today() {
    let offers = ("capabilities", "every offer");
    crate::from_the_future::check_reader(offers, "uploads", |answer| {
        let max = offered_max(answer.to_string().as_bytes())?;
        assert_eq!(answer["capabilities"]["uploads"]["maxBytes"], max);
        Some(max)
    });
}
/// #1197: the answer to an upload, from the example the daemon's own tests read
/// too. A type that the app does not know is a plain file (#1245).
#[test]
fn a_later_daemon_stores_an_upload_as_the_example_says() {
    use crate::from_the_future::{check_reader, with_values};
    let uploaded = ("actions", "file uploaded");
    // The bytes that the daemon's own test uploads.
    let read = |answer: &Value| {
        let read = validate(answer.to_string().as_bytes(), b"hello from the mac\n")?;
        let upload = &answer["upload"];
        assert_eq!(
            (&upload["id"], &upload["path"]),
            (&json!(read.id), &json!(read.path))
        );
        let known = upload["type"] != crate::from_the_future::LATER;
        let plain = json!("application/octet-stream");
        let mime = if known { &upload["type"] } else { &plain };
        assert_eq!(
            (&upload["bytes"], mime),
            (&json!(read.bytes), &json!(read.mime))
        );
        Some(read)
    };
    check_reader(uploaded, "rust", read);
    for answer in with_values(uploaded, "/upload/type") {
        assert!(read(&answer).is_some(), "{answer}");
    }
}
