#![allow(clippy::unwrap_used)]
use super::*;
use serde_json::{Value, json};
use std::{
    io::{Cursor, Read, Write},
    os::unix::fs::OpenOptionsExt,
    sync::mpsc,
};

/// A fake daemon: answers identity proofs and the capabilities request, and
/// echoes every port WebSocket with an `echo:` prefix on each frame.
struct Daemon {
    _sandbox: super::super::tests::Sandbox,
    path: std::path::PathBuf,
    source: CatalogSource,
    /// One line per port upgrade: its request path.
    upgrades: mpsc::Receiver<String>,
    stop: Arc<AtomicBool>,
}
impl Drop for Daemon {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

fn fake_daemon() -> Daemon {
    daemon_offering(json!({"version":1,"path":"/api/v2/port"}))
}

fn daemon_offering(offer: Value) -> Daemon {
    let sandbox = super::super::tests::Sandbox::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let path = sandbox.0.join("daemon.json");
    let record = json!({"pid":123,"port":listener.local_addr().unwrap().port(),"protocolVersion":4,
        "productVersion":"2.9.29","instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        "startedAt":"2026-10-25T02:00:00Z","bindHostname":"127.0.0.1","authToken":"fixture-private"});
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .unwrap()
        .write_all(record.to_string().as_bytes())
        .unwrap();
    let identity = json!({"pid":123,"ok":true,"protocolVersion":4,"productVersion":"2.9.29",
        "instanceId":record["instanceId"],"startedAt":record["startedAt"]});
    let mut capabilities = json!({"status":"ok","capabilities":{}});
    if !offer.is_null() {
        capabilities["capabilities"]["portForward"] = offer;
    }
    let (seen, upgrades) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    listener.set_nonblocking(true).unwrap();
    thread::spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            let socket = match listener.accept() {
                Ok((socket, _)) => socket,
                Err(_) => {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
            };
            socket.set_nonblocking(false).unwrap();
            let (identity, capabilities, seen) =
                (identity.clone(), capabilities.clone(), seen.clone());
            thread::spawn(move || serve_daemon(socket, &identity, &capabilities, &seen));
        }
    });
    Daemon {
        source: CatalogSource::Local(path.clone()),
        path,
        _sandbox: sandbox,
        upgrades,
        stop,
    }
}

struct Replay {
    head: Cursor<Vec<u8>>,
    socket: TcpStream,
}
impl Read for Replay {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.head.read(buf)?;
        if n > 0 { Ok(n) } else { self.socket.read(buf) }
    }
}
impl Write for Replay {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.socket.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.socket.flush()
    }
}

fn read_head(socket: &mut TcpStream) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        socket.read_exact(&mut byte).ok()?;
        bytes.push(byte[0]);
    }
    Some(bytes)
}

fn respond(socket: &mut TcpStream, body: &Value, close: bool) {
    let body = body.to_string();
    let _ = write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n{body}",
        body.len(),
        if close { "close" } else { "keep-alive" }
    );
}

#[allow(clippy::result_large_err)]
fn serve_daemon(
    mut socket: TcpStream,
    identity: &Value,
    capabilities: &Value,
    seen: &mpsc::Sender<String>,
) {
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    while let Some(head) = read_head(&mut socket) {
        let text = String::from_utf8(head.clone()).unwrap();
        let line = text.lines().next().unwrap_or_default().to_owned();
        let lower = text.to_ascii_lowercase();
        if line.starts_with("GET /identity ") {
            respond(&mut socket, identity, false);
        } else if line.starts_with("POST /api/v2/capabilities?portForward=1 ") {
            let length = lower
                .lines()
                .find_map(|l| l.strip_prefix("content-length: "))
                .map_or(0, |n| n.trim().parse::<usize>().unwrap());
            let mut body = vec![0; length];
            socket.read_exact(&mut body).unwrap();
            respond(&mut socket, capabilities, true);
            return;
        } else if line.starts_with("GET /api/v2/port?") {
            let path = line.split(' ').nth(1).unwrap_or_default().to_owned();
            let replay = Replay {
                head: Cursor::new(head),
                socket: socket.try_clone().unwrap(),
            };
            let mut ws = tungstenite::accept_hdr(
                replay,
                |request: &tungstenite::handshake::server::Request,
                 mut response: tungstenite::handshake::server::Response| {
                    assert_eq!(
                        request.headers().get("authorization").unwrap(),
                        "Bearer fixture-private"
                    );
                    assert_eq!(
                        request.headers().get("sec-websocket-protocol").unwrap(),
                        "tmux-ide-port-v1"
                    );
                    response.headers_mut().insert(
                        "Sec-WebSocket-Protocol",
                        "tmux-ide-port-v1".parse().unwrap(),
                    );
                    Ok(response)
                },
            )
            .unwrap();
            let _ = seen.send(path);
            ws.get_mut().socket.set_read_timeout(None).unwrap();
            // Echo each frame; answer a half-close with a count, then close.
            let mut total = 0usize;
            loop {
                match ws.read() {
                    Ok(tungstenite::Message::Binary(bytes)) if bytes.is_empty() => {
                        let _ = ws.send(tungstenite::Message::Binary(
                            format!("total:{total}").into_bytes().into(),
                        ));
                        let _ = ws.send(tungstenite::Message::Binary(Vec::new().into()));
                    }
                    Ok(tungstenite::Message::Binary(bytes)) if bytes.as_ref() == b"bye" => {
                        // The dev server ends its side while the browser's stays open.
                        let _ = ws.send(tungstenite::Message::Binary(b"ok".to_vec().into()));
                        let _ = ws.send(tungstenite::Message::Binary(Vec::new().into()));
                    }
                    Ok(tungstenite::Message::Binary(bytes)) => {
                        total += bytes.len();
                        if bytes.len() < 64 {
                            let mut reply = b"echo:".to_vec();
                            reply.extend_from_slice(&bytes);
                            let _ = ws.send(tungstenite::Message::Binary(reply.into()));
                        }
                    }
                    Ok(tungstenite::Message::Close(_)) | Err(_) => return,
                    Ok(_) => {}
                }
            }
        } else {
            panic!("unexpected request {line}");
        }
    }
}

/// Plays a client of another OS user, or this one.
struct FakeOwner(bool);
impl PeerOwner for FakeOwner {
    fn is_own(&self, _: SocketAddr, _: SocketAddr) -> bool {
        self.0
    }
}

fn policy() -> ForwardPolicy {
    ForwardPolicy {
        peer_owner: Arc::new(FakeOwner(true)),
        ..ForwardPolicy::default()
    }
}

/// A port nobody listens on right now.
fn free_port() -> u32 {
    u32::from(
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port(),
    )
}

fn connect(forward: &PortForward) -> TcpStream {
    let stream = TcpStream::connect(("127.0.0.1", forward.local_port())).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
}

fn read_some(stream: &mut TcpStream) -> String {
    let mut buffer = [0u8; 256];
    let n = stream.read(&mut buffer).unwrap();
    String::from_utf8_lossy(&buffer[..n]).into_owned()
}

fn wait_for(what: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if what() {
            return true;
        }
        thread::sleep(Duration::from_millis(5));
    }
    false
}

#[test]
fn two_connections_become_two_websockets_to_the_fixed_port() {
    let daemon = fake_daemon();
    let remote = free_port();
    let forward = PortForward::open(daemon.source.clone(), remote, policy()).unwrap();
    assert_eq!(u32::from(forward.remote_port()), remote);
    let mut first = connect(&forward);
    let mut second = connect(&forward);
    first.write_all(b"one").unwrap();
    second.write_all(b"two").unwrap();
    assert_eq!(read_some(&mut first), "echo:one");
    assert_eq!(read_some(&mut second), "echo:two");
    let paths: Vec<String> = (0..2)
        .map(|_| {
            daemon
                .upgrades
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
        })
        .collect();
    assert_eq!(paths, vec![format!("/api/v2/port?port={remote}"); 2]);
    assert!(wait_for(
        || forward.state() == ForwardState::Open { connections: 2 }
    ));
}

#[test]
fn a_free_port_is_held_on_both_loopbacks_and_nowhere_else() {
    let remote = u16::try_from(free_port()).unwrap();
    let listeners = bind(remote).unwrap();
    assert_eq!(listeners.port, remote);
    assert_eq!(
        listeners.v4.local_addr().unwrap(),
        SocketAddr::from((Ipv4Addr::LOCALHOST, remote))
    );
    // Every Mac and CI host this runs on has an IPv6 loopback.
    let v6 = listeners.v6.as_ref().unwrap();
    assert_eq!(
        v6.local_addr().unwrap(),
        SocketAddr::from((Ipv6Addr::LOCALHOST, remote))
    );
    // Held: a second claim of the same number moves to a port free on both.
    let moved = bind(remote).unwrap();
    assert_ne!(moved.port, remote);
    assert!(moved.v4.local_addr().unwrap().ip().is_loopback());
    assert!(moved.v6.is_some());
}

/// Another listener on any address `localhost:P` can reach: the forward must
/// not take P, or the browser's first try (`[::1]`) or its only try reaches
/// that listener and not the forward.
fn assert_moves_off(foreign: &str) {
    let port = u16::try_from(free_port()).unwrap();
    let Ok(other) = TcpListener::bind(format!("{foreign}:{port}")) else {
        return; // That address family is unavailable on this host.
    };
    let listeners = bind(port).unwrap();
    assert_ne!(listeners.port, port, "{foreign}:{port} was shared");
    drop(other);
}

#[test]
fn a_port_held_on_the_ipv6_loopback_is_taken() {
    assert_moves_off("[::1]");
}

#[test]
fn a_port_held_on_the_ipv6_wildcard_is_taken() {
    assert_moves_off("[::]");
}

#[test]
fn a_port_held_on_the_ipv4_wildcard_or_loopback_is_taken() {
    assert_moves_off("0.0.0.0");
    assert_moves_off("127.0.0.1");
}

#[test]
fn a_forward_answers_on_both_loopbacks_and_names_what_it_holds() {
    let daemon = fake_daemon();
    let remote = free_port();
    let forward = PortForward::open(daemon.source.clone(), remote, policy()).unwrap();
    assert_eq!(u32::from(forward.local_port()), remote);
    assert_eq!(forward.local_address(), format!("localhost:{remote}"));
    for host in ["127.0.0.1", "[::1]"] {
        let mut stream = TcpStream::connect(format!("{host}:{}", forward.local_port())).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(b"hi").unwrap();
        assert_eq!(read_some(&mut stream), "echo:hi", "{host}");
    }
    // A taken number: another port, still named for what the forward holds.
    let taken = TcpListener::bind("[::1]:0").unwrap();
    let busy = taken.local_addr().unwrap().port();
    let moved = PortForward::open(daemon.source.clone(), u32::from(busy), policy()).unwrap();
    assert_ne!(moved.local_port(), busy);
    assert_eq!(moved.remote_port(), busy);
    assert_eq!(
        moved.local_address(),
        format!("localhost:{}", moved.local_port())
    );
}

#[test]
fn a_connection_from_another_os_user_opens_no_websocket() {
    let daemon = fake_daemon();
    let forward = PortForward::open(
        daemon.source.clone(),
        free_port(),
        ForwardPolicy {
            peer_owner: Arc::new(FakeOwner(false)),
            ..ForwardPolicy::default()
        },
    )
    .unwrap();
    let mut stranger = connect(&forward);
    let _ = stranger.write_all(b"GET / HTTP/1.1\r\n\r\n");
    let mut buffer = [0u8; 16];
    // Closed without a byte back.
    assert!(matches!(stranger.read(&mut buffer), Ok(0) | Err(_)));
    assert!(
        daemon
            .upgrades
            .recv_timeout(Duration::from_millis(300))
            .is_err()
    );
}

#[test]
fn a_daemon_that_does_not_offer_it_opens_no_listener() {
    let daemon = daemon_offering(Value::Null);
    let error = PortForward::open(daemon.source.clone(), free_port(), policy()).err();
    assert!(matches!(error, Some(PortForwardError::Unsupported)));
    let other = daemon_offering(json!({"version":2,"path":"/api/v2/port"}));
    let error = PortForward::open(other.source.clone(), free_port(), policy()).err();
    assert!(matches!(error, Some(PortForwardError::Unsupported)));
}

#[test]
fn ports_out_of_range_are_refused_before_anything_is_asked() {
    let daemon = fake_daemon();
    for port in [0, 65536, 70000] {
        let error = PortForward::open(daemon.source.clone(), port, policy()).err();
        assert!(matches!(error, Some(PortForwardError::InvalidPort(p)) if p == port));
    }
}

#[test]
fn a_machine_has_one_forward_per_port_and_at_most_eight() {
    let daemon = fake_daemon();
    let remote = free_port();
    let first = PortForward::open(daemon.source.clone(), remote, policy()).unwrap();
    let again = PortForward::open(daemon.source.clone(), remote, policy()).err();
    assert!(
        matches!(again, Some(PortForwardError::AlreadyForwarded { remote: r, local })
        if u32::from(r) == remote && local == first.local_port())
    );
    let mut held = vec![first];
    while held.len() < MAX_FORWARDS_PER_MACHINE {
        held.push(PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap());
    }
    let ninth = PortForward::open(daemon.source.clone(), free_port(), policy()).err();
    assert!(matches!(ninth, Some(PortForwardError::TooMany)));
    // Another machine is not affected, and a closed forward frees its slot.
    let other = fake_daemon();
    let _elsewhere = PortForward::open(other.source.clone(), free_port(), policy()).unwrap();
    held.pop();
    assert!(PortForward::open(daemon.source.clone(), free_port(), policy()).is_ok());
}

#[test]
fn open_connections_are_capped_per_forward() {
    let daemon = fake_daemon();
    let forward = PortForward::open(
        daemon.source.clone(),
        free_port(),
        ForwardPolicy {
            max_connections: 1,
            ..policy()
        },
    )
    .unwrap();
    let mut first = connect(&forward);
    first.write_all(b"a").unwrap();
    assert_eq!(read_some(&mut first), "echo:a");
    let mut second = connect(&forward);
    let _ = second.write_all(b"b");
    let mut buffer = [0u8; 16];
    assert!(matches!(second.read(&mut buffer), Ok(0) | Err(_)));
    assert!(daemon.upgrades.recv_timeout(Duration::from_secs(5)).is_ok());
    assert!(
        daemon
            .upgrades
            .recv_timeout(Duration::from_millis(300))
            .is_err()
    );
}

#[test]
fn new_connections_are_rate_limited_per_forward() {
    let daemon = fake_daemon();
    let forward = PortForward::open(
        daemon.source.clone(),
        free_port(),
        ForwardPolicy {
            max_new_per_second: 2,
            ..policy()
        },
    )
    .unwrap();
    let mut streams: Vec<TcpStream> = (0..3).map(|_| connect(&forward)).collect();
    let mut answered = 0;
    for (index, stream) in streams.iter_mut().enumerate() {
        let _ = stream.write_all(format!("{index}").as_bytes());
        let mut buffer = [0u8; 16];
        if matches!(stream.read(&mut buffer), Ok(n) if n > 0) {
            answered += 1;
        }
    }
    assert_eq!(answered, 2);
}

#[test]
fn closing_the_forward_ends_its_connections_and_its_listener() {
    let daemon = fake_daemon();
    let forward = PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap();
    let port = forward.local_port();
    let mut live = connect(&forward);
    live.write_all(b"x").unwrap();
    assert_eq!(read_some(&mut live), "echo:x");
    drop(forward);
    let mut buffer = [0u8; 16];
    assert!(matches!(live.read(&mut buffer), Ok(0) | Err(_)));
    assert!(wait_for(|| TcpStream::connect(("127.0.0.1", port)).is_err()));
}

#[test]
fn closing_ends_idle_connections_at_once_not_at_the_next_poll() {
    let daemon = fake_daemon();
    let forward = PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap();
    let mut streams: Vec<TcpStream> = (0..5)
        .map(|index| {
            let mut stream = connect(&forward);
            stream.write_all(format!("{index}").as_bytes()).unwrap();
            assert_eq!(read_some(&mut stream), format!("echo:{index}"));
            stream
        })
        .collect();
    let started = Instant::now();
    forward.close();
    for stream in &mut streams {
        let mut buffer = [0u8; 16];
        assert!(matches!(stream.read(&mut buffer), Ok(0) | Err(_)));
    }
    // The pump's own poll tick is 250 ms; closing shuts the sockets down now.
    let elapsed = started.elapsed();
    assert!(elapsed < Duration::from_millis(80), "{elapsed:?}");
}

#[test]
fn an_unreachable_machine_closes_the_forward_and_says_so() {
    let daemon = fake_daemon();
    let forward = PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap();
    let port = forward.local_port();
    std::fs::remove_file(&daemon.path).unwrap();
    let mut client = connect(&forward);
    let _ = client.write_all(b"x");
    let mut buffer = [0u8; 16];
    assert!(matches!(client.read(&mut buffer), Ok(0) | Err(_)));
    assert!(wait_for(|| forward.state() == ForwardState::Unreachable));
    assert!(wait_for(|| TcpStream::connect(("127.0.0.1", port)).is_err()));
}

#[test]
fn a_large_upload_and_a_half_close_pass_through() {
    let daemon = fake_daemon();
    let forward = PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap();
    let mut client = connect(&forward);
    let block = vec![7u8; 256 * 1024];
    for _ in 0..16 {
        client.write_all(&block).unwrap();
    }
    client.shutdown(Shutdown::Write).unwrap();
    let mut reply = String::new();
    client.read_to_string(&mut reply).unwrap();
    assert_eq!(reply, format!("total:{}", 16 * 256 * 1024));
}

#[test]
fn the_daemon_side_ending_first_reaches_the_client_as_eof() {
    let daemon = fake_daemon();
    let forward = PortForward::open(daemon.source.clone(), free_port(), policy()).unwrap();
    let mut client = connect(&forward);
    client.write_all(b"bye").unwrap();
    // The client's own write side stays open; it still sees the end.
    let mut reply = String::new();
    client.read_to_string(&mut reply).unwrap();
    assert_eq!(reply, "ok");
}

#[test]
fn reads_the_capability_offer() {
    let offer = |value: Value| offers_port_forward(value.to_string().as_bytes());
    assert!(offer(
        json!({"status":"ok","capabilities":{"portForward":{"version":1,"path":"/api/v2/port"}}})
    ));
    assert!(!offer(json!({"status":"ok","capabilities":{}})));
    assert!(!offer(
        json!({"status":"ok","capabilities":{"portForward":{"version":1,"path":"/elsewhere"}}})
    ));
    assert!(!offer(
        json!({"status":"error","capabilities":{"portForward":{"version":1,"path":"/api/v2/port"}}})
    ));
}

mod owner {
    use super::super::super::port_forward_peer::{LsofPeerOwner, PeerOwner, owner_of};
    use std::net::{SocketAddr, TcpListener, TcpStream};

    fn addr(text: &str) -> SocketAddr {
        text.parse().unwrap()
    }

    #[test]
    fn finds_the_owner_of_the_clients_end_only() {
        let client = addr("127.0.0.1:52000");
        let listener = addr("127.0.0.1:3000");
        let output = "p100\nu501\nf12\nn127.0.0.1:3000->127.0.0.1:52000\np200\nu502\nf7\nn127.0.0.1:52000->127.0.0.1:3000\n";
        assert_eq!(owner_of(output, client, listener), Some(502));
        // Only the listener's side printed (the client is another user's): no owner.
        let ours_only = "p100\nu501\nf12\nn127.0.0.1:3000->127.0.0.1:52000\n";
        assert_eq!(owner_of(ours_only, client, listener), None);
        assert_eq!(owner_of("", client, listener), None);
        // A process line resets the owner, so a socket can't borrow the previous process's user.
        let reset = "p100\nu501\np200\nn127.0.0.1:52000->127.0.0.1:3000\n";
        assert_eq!(owner_of(reset, client, listener), None);
    }

    #[test]
    fn prints_ipv6_and_mapped_ipv4_as_lsof_does() {
        let output = "p1\nu42\nn[::1]:52000->[::1]:3000\n";
        assert_eq!(
            owner_of(output, addr("[::1]:52000"), addr("[::1]:3000")),
            Some(42)
        );
        let mapped = "p1\nu42\nn127.0.0.1:52000->127.0.0.1:3000\n";
        assert_eq!(
            owner_of(
                mapped,
                addr("[::ffff:127.0.0.1]:52000"),
                addr("127.0.0.1:3000")
            ),
            Some(42)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_connection_from_this_process_is_this_users() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (accepted, peer) = listener.accept().unwrap();
        let local = accepted.local_addr().unwrap();
        assert_eq!(peer, client.local_addr().unwrap());
        assert!(LsofPeerOwner::default().is_own(peer, local));
        // The pair the other way round is the listener's own socket, not a client.
        assert!(!LsofPeerOwner::default().is_own(local, addr("127.0.0.1:1")));
    }
}
