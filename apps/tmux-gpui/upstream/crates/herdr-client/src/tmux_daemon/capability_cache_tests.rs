//! #978: an issue asks the daemon's capabilities in one request, and a
//! reconnect to the same daemon instance asks none: the answer outlives
//! `forget_known_servers` and a fresh server client.
#![allow(clippy::unwrap_used)]
use super::super::native_surface_capability::{capabilities_path, forget_capabilities};
use super::*;
use std::{
    io::{Read, Write},
    net::TcpListener,
    os::unix::fs::OpenOptionsExt,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const INSTANCE: &str = "6b0c1f8e-2d55-4a63-9e0b-4f1b2c3d4e5f";
const OTHER: &str = "7c1d2f9e-3e66-4b74-8f1c-5a2b3c4d5e6f";
const SERVER: &str = "tmux-server.0123456789abcdef0123456789abcdef";

fn reply(socket: &mut std::net::TcpStream, body: &serde_json::Value) {
    let body = body.to_string();
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    socket.write_all(head.as_bytes()).unwrap();
    socket.write_all(body.as_bytes()).unwrap();
}
/// The request line; an issue's body follows it on the next line.
fn read(socket: &mut std::net::TcpStream) -> String {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).unwrap();
        bytes.push(byte[0]);
    }
    let head = String::from_utf8(bytes).unwrap();
    let length = (head.lines())
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case("content-length"))
        .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
    let mut body = vec![0; length];
    socket.read_exact(&mut body).unwrap();
    let line = head.lines().next().unwrap_or_default();
    if line.contains("/pane-streams/issue") {
        return format!("{line}\n{}", String::from_utf8(body).unwrap());
    }
    line.to_owned()
}

/// A local daemon that grants many-pane and native surfaces, and the request
/// lines it saw. It answers each issue with a refusal: only what the app asks
/// before the issue matters here.
fn daemon(
    sandbox: &super::super::tests::Sandbox,
    instance: &'static str,
    version: &str,
) -> (super::super::owner::Owner, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let record = serde_json::json!({"pid":123,"port":port,"protocolVersion":4,"productVersion":version,"instanceId":instance,"startedAt":"2026-10-25T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-secret"});
    let mut identity = record.clone();
    identity.as_object_mut().unwrap().remove("authToken");
    let mut daemon = identity.clone();
    identity["ok"] = true.into();
    daemon.as_object_mut().unwrap().remove("pid");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let lines = seen.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let mut socket = match listener.accept() {
                Ok((socket, _)) => socket,
                Err(_) => {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
            };
            socket.set_nonblocking(false).unwrap();
            let line = read(&mut socket);
            lines.lock().unwrap().push(line.clone());
            if line.contains("/identity") {
                reply(&mut socket, &identity);
            } else if line.starts_with("POST /api/v2/capabilities") {
                reply(
                    &mut socket,
                    &serde_json::json!({"status":"ok","daemon":daemon,"capabilities":{
                        "nativeSurfaces":{"supported":true,"available":true,"protocolVersion":116},
                        "manyPane":{"supported":true,"protocolVersion":126}}}),
                );
            } else if line.starts_with("GET ") && line.contains("tmux-servers") {
                reply(
                    &mut socket,
                    &serde_json::json!({"version":1,"servers":[{"state":"online","label":"fixture","serverId":SERVER,"generation":instance}]}),
                );
            } else {
                reply(
                    &mut socket,
                    &serde_json::json!({"status":"error","error":{"code":"daemon-unavailable","reason":"fixture","retryable":true}}),
                );
            }
        }
    });
    let path = sandbox.0.join("daemon.json");
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let (record, fingerprint) = super::super::record::read(&path).unwrap();
    let owner = super::super::owner::Owner::Local(Arc::new(LocalDaemon {
        base_url: record.endpoint().unwrap(),
        record,
        fingerprint,
        path,
        agent: super::super::agent(),
    }));
    (owner, seen)
}
fn selection() -> TerminalSelection {
    TerminalSelection {
        workspace_name: "fixture".into(),
        live_session_id: "live-session.0123456789abcdef0123".into(),
        selected_pane: "pane.first".into(),
        visible_panes: vec!["pane.first".into()],
        mode: ViewerMode::Interactive,
        window: None,
    }
}
fn scope(instance: &str) -> crate::tmux_handoff::ServerScope {
    crate::tmux_handoff::ServerScope {
        server_id: SERVER.into(),
        generation: instance.into(),
    }
}
fn capability_requests(seen: &Mutex<Vec<String>>) -> Vec<String> {
    (seen.lock().unwrap().iter())
        .filter(|line| line.contains("/capabilities"))
        .cloned()
        .collect()
}

#[test]
fn an_issue_asks_one_capabilities_request_and_a_reconnect_asks_none() {
    forget_capabilities();
    let sandbox = super::super::tests::Sandbox::new();
    let (owner, seen) = daemon(&sandbox, INSTANCE, "2.9.31");
    let client = owner.select_server(&scope(INSTANCE)).unwrap();
    let _ = client.issue_terminal(&selection());
    // One request, for both questions where both are asked.
    let path = capabilities_path(cfg!(target_os = "macos"), true).unwrap();
    assert_eq!(
        capability_requests(&seen),
        [format!("POST /{path} HTTP/1.1")]
    );
    // Home, a refresh or a recovery starts over; the daemon is the same.
    crate::tmux_daemon::forget_known_servers();
    let client = owner.select_server(&scope(INSTANCE)).unwrap();
    let _ = client.issue_terminal(&selection());
    assert_eq!(capability_requests(&seen).len(), 1, "{:?}", seen.lock());
}

/// Spelled out, not compared with the code that builds the path: a local
/// daemon is asked for many-pane, and one that grants it is offered 126.
#[test]
fn a_local_daemon_that_grants_many_pane_is_offered_126() {
    forget_capabilities();
    let sandbox = super::super::tests::Sandbox::new();
    let (owner, seen) = daemon(&sandbox, INSTANCE, "2.9.31");
    let client = owner.select_server(&scope(INSTANCE)).unwrap();
    let _ = client.issue_terminal(&selection());
    let asked = capability_requests(&seen);
    assert!(
        asked.len() == 1 && asked[0].contains("manyPane=1"),
        "{asked:?}"
    );
    let issues: Vec<serde_json::Value> = (seen.lock().unwrap().iter())
        .filter_map(|line| line.split_once('\n'))
        .map(|(_, body)| serde_json::from_str(body).unwrap())
        .collect();
    assert_eq!(issues.len(), 1);
    let stream = &issues[0]["stream"];
    let versions = &stream["terminalDelivery"]["protocolVersions"];
    assert!(
        versions.as_array().unwrap().contains(&126.into()),
        "{versions}"
    );
    assert_eq!(stream["manyPane"], serde_json::json!({"warm": []}));
}

#[test]
fn another_daemon_instance_or_version_is_asked_again() {
    forget_capabilities();
    let sandbox = super::super::tests::Sandbox::new();
    let (owner, seen) = daemon(&sandbox, INSTANCE, "2.9.31");
    let client = owner.select_server(&scope(INSTANCE)).unwrap();
    let _ = client.issue_terminal(&selection());
    assert_eq!(capability_requests(&seen).len(), 1);
    // The same instance id, another product version: asked again.
    let other = super::super::tests::Sandbox::new();
    let (owner, seen) = daemon(&other, INSTANCE, "2.9.32");
    let client = owner.select_server(&scope(INSTANCE)).unwrap();
    let _ = client.issue_terminal(&selection());
    assert_eq!(capability_requests(&seen).len(), 1);
    // Another instance, the same version: asked again.
    let third = super::super::tests::Sandbox::new();
    let (owner, seen) = daemon(&third, OTHER, "2.9.31");
    let client = owner.select_server(&scope(OTHER)).unwrap();
    let _ = client.issue_terminal(&selection());
    assert_eq!(capability_requests(&seen).len(), 1);
}
