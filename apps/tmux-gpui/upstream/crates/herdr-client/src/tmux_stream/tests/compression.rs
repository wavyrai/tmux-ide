//! #991: compression on SSH routes, end to end through the stream's worker.
use super::super::*;
use flate2::{Compress, Compression, FlushCompress};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    thread,
    time::Duration,
};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
const WAIT: Duration = Duration::from_secs(3);

/// The daemon's half: one raw deflate stream, sync-flushed, tail stripped.
fn deflate(stream: &mut Compress, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 64);
    stream
        .compress_vec(payload, &mut out, FlushCompress::Sync)
        .unwrap();
    assert!(out.ends_with(&[0, 0, 0xff, 0xff]));
    out.truncate(out.len() - 4);
    [vec![kind], out].concat()
}

fn answer_identity(stream: &mut TcpStream, identity: &serde_json::Value) {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        request.push(byte[0]);
    }
    let body = serde_json::to_vec(identity).unwrap();
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
        body.len()
    )
    .unwrap();
    stream.write_all(&body).unwrap();
}

/// A daemon that upgrades (after the identity proof when `remote`), answers
/// `deflate-v1` when `answer`, and sends `ready` compressed when `compressed`.
/// It returns the compression header the client sent, if any.
fn daemon(
    remote: bool,
    answer: bool,
    compressed: bool,
) -> (u16, thread::JoinHandle<Option<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (_, identity) = super::remote::fixture();
    let served = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        if remote {
            answer_identity(&mut stream, &identity);
        }
        let mut asked = None;
        #[allow(clippy::result_large_err)]
        let mut socket = tungstenite::accept_hdr(
            stream,
            |request: &Request, mut response: Response| -> Result<Response, ErrorResponse> {
                asked = request
                    .headers()
                    .get("x-tmux-ide-compression")
                    .map(|value| value.to_str().unwrap().to_owned());
                let headers = response.headers_mut();
                headers.insert("Sec-WebSocket-Protocol", SUBPROTOCOL.parse().unwrap());
                if answer {
                    headers.insert("X-Tmux-Ide-Compression", "deflate-v1".parse().unwrap());
                }
                Ok(response)
            },
        )
        .unwrap();
        let redemption = socket.read().unwrap().into_text().unwrap();
        assert!(redemption.contains("ps2_"));
        let ready = super::transport::ready();
        if compressed {
            let mut stream = Compress::new(Compression::default(), false);
            socket
                .send(tungstenite::Message::Binary(
                    deflate(&mut stream, 0x01, ready.as_bytes()).into(),
                ))
                .unwrap();
        } else {
            socket
                .send(tungstenite::Message::Text(ready.into()))
                .unwrap();
        }
        // Hold the socket open until the client has read.
        let _ = socket.read();
        asked
    });
    (port, served)
}

fn first_event(client: &PaneStream) -> Result<Event, Error> {
    match client.events().recv_timeout(WAIT) {
        Ok(event) => Ok(event),
        Err(_) => Err(client.completion().recv_timeout(WAIT).unwrap()),
    }
}

#[test]
fn a_local_stream_never_asks_for_compression() {
    let (port, served) = daemon(false, false, false);
    let client = PaneStream::spawn(super::transport::options(port)).unwrap();
    assert!(matches!(first_event(&client), Ok(Event::Ready(_))));
    client.cancel();
    assert_eq!(served.join().unwrap(), None);
}

#[test]
fn a_local_stream_reads_plain_frames_even_from_a_daemon_that_answers() {
    // The daemon only compresses for a client that asked; an answer the local
    // stream did not ask for does not turn its inflater on.
    let (port, served) = daemon(false, true, false);
    let client = PaneStream::spawn(super::transport::options(port)).unwrap();
    assert!(matches!(first_event(&client), Ok(Event::Ready(_))));
    client.cancel();
    served.join().unwrap();
}

#[test]
fn a_remote_stream_asks_and_inflates_what_the_daemon_compressed() {
    let (port, served) = daemon(true, true, true);
    let (peer, _) = super::remote::fixture();
    let client = PaneStream::spawn_remote(super::transport::options(port), peer).unwrap();
    assert!(matches!(first_event(&client), Ok(Event::Ready(_))));
    client.cancel();
    assert_eq!(served.join().unwrap().as_deref(), Some("deflate-v1"));
}

#[test]
fn a_remote_stream_to_an_old_daemon_streams_plainly() {
    let (port, served) = daemon(true, false, false);
    let (peer, _) = super::remote::fixture();
    let client = PaneStream::spawn_remote(super::transport::options(port), peer).unwrap();
    assert!(matches!(first_event(&client), Ok(Event::Ready(_))));
    client.cancel();
    assert_eq!(served.join().unwrap().as_deref(), Some("deflate-v1"));
}

#[test]
fn a_compressed_stream_refuses_a_plain_text_frame() {
    // Once the daemon answered, every data message is compressed.
    let (port, served) = daemon(true, true, false);
    let (peer, _) = super::remote::fixture();
    let client = PaneStream::spawn_remote(super::transport::options(port), peer).unwrap();
    assert!(matches!(first_event(&client), Err(Error::Frame)));
    client.cancel();
    served.join().unwrap();
}

/// #1003: what the app does on an SSH attach. The socket is dialed and proven
/// before the stream opens, and the daemon's second message continues the
/// deflate stream of its first. Only `deflate-v1` turns the inflater on.
#[test]
fn an_ssh_attach_on_a_prepared_socket_inflates_more_than_its_first_message() {
    for answer in ["deflate-v1", "deflate-v2"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (peer, identity) = super::remote::fixture();
        let prepared = PreparedSocket::spawn(port, peer.clone(), WAIT);
        // The one connection this daemon takes is the prepared socket.
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        answer_identity(&mut stream, &identity);
        drop(listener);
        let served = thread::spawn(move || {
            let mut asked = None;
            #[allow(clippy::result_large_err)]
            let mut socket = tungstenite::accept_hdr(
                stream,
                |request: &Request, mut response: Response| -> Result<Response, ErrorResponse> {
                    asked = request.headers().get("x-tmux-ide-compression").cloned();
                    let headers = response.headers_mut();
                    headers.insert("Sec-WebSocket-Protocol", SUBPROTOCOL.parse().unwrap());
                    headers.insert("X-Tmux-Ide-Compression", answer.parse().unwrap());
                    Ok(response)
                },
            )
            .unwrap();
            assert!(socket.read().unwrap().into_text().unwrap().contains("ps2_"));
            let fault =
                r#"{"type":"pane-fault","pane":"pane.one","reason":"backlog","retryInMs":0}"#;
            let mut compress = Compress::new(Compression::default(), false);
            for message in [super::transport::ready().as_str(), fault, fault] {
                socket
                    .send(if answer == "deflate-v1" {
                        let frame = deflate(&mut compress, 0x01, message.as_bytes());
                        tungstenite::Message::Binary(frame.into())
                    } else {
                        tungstenite::Message::Text(message.to_owned().into())
                    })
                    .unwrap();
            }
            // Hold the socket open until the client has read.
            let _ = socket.read();
            asked
        });
        let mut options = super::transport::options(port);
        options.upgrade.prepared = Some(prepared);
        let client = PaneStream::spawn_remote(options, peer).unwrap();
        assert!(
            matches!(first_event(&client), Ok(Event::Ready(_))),
            "{answer}"
        );
        for _ in 0..2 {
            assert!(
                matches!(first_event(&client), Ok(Event::PaneFault(_))),
                "{answer}"
            );
        }
        client.cancel();
        assert_eq!(served.join().unwrap().unwrap(), "deflate-v1", "{answer}");
    }
}
