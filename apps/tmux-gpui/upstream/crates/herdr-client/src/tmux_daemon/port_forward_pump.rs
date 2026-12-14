//! Moves bytes between one accepted client socket and its WebSocket to the
//! daemon, in both directions, on one thread. A side is read only while the
//! other side can take what is read, so a slow browser slows the remote dev
//! server and never fills memory. A zero-length binary frame is a half-close.
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use std::{
    io::{ErrorKind, Read, Write},
    net::{Shutdown, TcpStream},
    sync::atomic::{AtomicBool, Ordering},
};
use tungstenite::{Message, WebSocket};

/// One read from the client becomes at most one frame of this size.
const CHUNK: usize = 64 * 1024;
/// Bytes from the daemon waiting for the client; the WebSocket is not read above this.
const CLIENT_BACKLOG: usize = 1024 * 1024;
const TICK: Timespec = Timespec {
    tv_sec: 0,
    tv_nsec: 250_000_000,
};

fn would_block(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
}

enum Flush {
    Done,
    Pending,
}

fn settled(result: tungstenite::Result<()>) -> Result<Flush, ()> {
    match result {
        Ok(()) => Ok(Flush::Done),
        // The frame is queued; it goes out on a later flush.
        Err(tungstenite::Error::Io(error)) if would_block(&error) => Ok(Flush::Pending),
        Err(_) => Err(()),
    }
}

fn flush(ws: &mut WebSocket<TcpStream>) -> Result<Flush, ()> {
    settled(ws.flush())
}

/// Queues one binary frame and sends what the socket takes now.
fn send(ws: &mut WebSocket<TcpStream>, bytes: Vec<u8>) -> Result<Flush, ()> {
    match settled(ws.write(Message::Binary(bytes.into())))? {
        Flush::Done => flush(ws),
        Flush::Pending => Ok(Flush::Pending),
    }
}

/// Runs until either side closes or `stopped` is set. Both sockets must be
/// nonblocking. Returns when the connection is over; the caller drops both.
pub(super) fn pump(client: &mut TcpStream, ws: &mut WebSocket<TcpStream>, stopped: &AtomicBool) {
    let mut to_client: Vec<u8> = Vec::new();
    let mut ws_pending;
    let mut client_eof = false;
    let mut daemon_eof = false;
    let mut client_shut = false;
    let mut buffer = vec![0u8; CHUNK];
    loop {
        if stopped.load(Ordering::Acquire) {
            break;
        }
        // Daemon → client: drain what tungstenite can parse, while the client keeps up.
        while !daemon_eof && to_client.len() < CLIENT_BACKLOG {
            match ws.read() {
                Ok(Message::Binary(bytes)) if bytes.is_empty() => daemon_eof = true,
                Ok(Message::Binary(bytes)) => to_client.extend_from_slice(&bytes),
                Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => {}
                // Text is not part of this protocol; a close ends the connection.
                Ok(Message::Text(_) | Message::Close(_)) => return,
                Err(tungstenite::Error::Io(error)) if would_block(&error) => break,
                Err(_) => return,
            }
        }
        // Pongs tungstenite queued, and frames that did not fit before.
        match flush(ws) {
            Ok(Flush::Done) => ws_pending = false,
            Ok(Flush::Pending) => ws_pending = true,
            Err(()) => return,
        }
        while !to_client.is_empty() {
            match client.write(&to_client) {
                Ok(0) => return,
                Ok(n) => {
                    to_client.drain(..n);
                }
                Err(error) if would_block(&error) => break,
                Err(_) => return,
            }
        }
        if daemon_eof && to_client.is_empty() && !client_shut {
            let _ = client.shutdown(Shutdown::Write);
            client_shut = true;
        }
        // Client → daemon, only while the WebSocket has nothing left to flush.
        while !client_eof && !ws_pending {
            let sent = match client.read(&mut buffer) {
                Ok(0) => {
                    client_eof = true;
                    send(ws, Vec::new())
                }
                Ok(n) => send(ws, buffer[..n].to_vec()),
                Err(error) if would_block(&error) => break,
                Err(_) => return,
            };
            match sent {
                Ok(Flush::Done) => {}
                Ok(Flush::Pending) => ws_pending = true,
                Err(()) => return,
            }
        }
        if client_eof && client_shut && !ws_pending {
            let _ = ws.close(None);
            let _ = ws.flush();
            return;
        }
        let mut client_events = PollFlags::empty();
        if !client_eof && !ws_pending {
            client_events |= PollFlags::IN;
        }
        if !to_client.is_empty() {
            client_events |= PollFlags::OUT;
        }
        let mut ws_events = PollFlags::empty();
        if !daemon_eof && to_client.len() < CLIENT_BACKLOG {
            ws_events |= PollFlags::IN;
        }
        if ws_pending {
            ws_events |= PollFlags::OUT;
        }
        let mut fds = [
            PollFd::new(&*client, client_events),
            PollFd::new(ws.get_ref(), ws_events),
        ];
        if let Err(error) = poll(&mut fds, Some(&TICK))
            && error != rustix::io::Errno::INTR
        {
            return;
        }
        let failed = PollFlags::ERR | PollFlags::NVAL;
        if fds.iter().any(|fd| fd.revents().intersects(failed)) {
            return;
        }
    }
}
