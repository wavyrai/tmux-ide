//! #991: compression on SSH routes. A stream on a remote route asks for it in
//! the upgrade; a daemon that says `deflate-v1` in its 101 then sends every
//! data message as one binary frame `[kind][body]`. Local streams never ask,
//! and a daemon that does not answer streams plainly, as before.
//!
//! The body is raw deflate, sync-flushed, without its `00 00 ff ff` tail, and
//! every body continues the one deflate stream of the connection, so one
//! inflater lives as long as the stream.
use flate2::{Decompress, FlushDecompress, Status};

use super::Error;

pub(super) const HEADER: &str = "x-tmux-ide-compression";
pub(super) const DEFLATE_V1: &str = "deflate-v1";

const TEXT: u8 = 0x01;
const BINARY: u8 = 0x02;
/// A binary message sent as is, outside the deflate stream (graphics blobs).
const STORED_BINARY: u8 = 0x82;
const SYNC_TAIL: [u8; 4] = [0x00, 0x00, 0xff, 0xff];

pub(super) enum Inflated {
    Text(String),
    Binary(Vec<u8>),
}

pub(super) struct Inflater {
    stream: Decompress,
}

impl Inflater {
    pub(super) fn new() -> Self {
        Self {
            stream: Decompress::new(false),
        }
    }

    /// One frame's message, at most `limit` bytes once inflated; a larger one
    /// is refused before more than `limit` bytes are produced.
    pub(super) fn inflate(&mut self, frame: &[u8], limit: usize) -> Result<Inflated, Error> {
        let (&kind, body) = frame.split_first().ok_or(Error::Frame)?;
        match kind {
            STORED_BINARY if body.len() <= limit => return Ok(Inflated::Binary(body.to_vec())),
            STORED_BINARY => return Err(Error::FrameBound),
            TEXT | BINARY => {}
            _ => return Err(Error::Frame),
        }
        let input = [body, &SYNC_TAIL[..]].concat();
        let mut input = &input[..];
        let mut out = Vec::with_capacity((body.len() * 4).max(1024).min(limit + 1));
        loop {
            if out.len() == out.capacity() {
                // Output may still be waiting in the inflater: room for it
                // only while the message is within its limit.
                if out.len() > limit {
                    return Err(Error::FrameBound);
                }
                out.reserve_exact(out.len().max(1024).min(limit + 1 - out.len()));
            }
            let (taken, made) = (self.stream.total_in(), out.len());
            let status = self
                .stream
                .decompress_vec(input, &mut out, FlushDecompress::Sync)
                .map_err(|_| Error::Frame)?;
            let used = usize::try_from(self.stream.total_in() - taken).map_err(|_| Error::Frame)?;
            input = input.get(used..).ok_or(Error::Frame)?;
            if status == Status::StreamEnd {
                return Err(Error::Frame);
            }
            let stalled = used == 0 && out.len() == made;
            // All input taken, and nothing more came out (or room was left):
            // nothing is left inside.
            if input.is_empty() && (stalled || out.len() < out.capacity()) {
                break;
            }
            if stalled {
                return Err(Error::Frame);
            }
        }
        if out.len() > limit {
            return Err(Error::FrameBound);
        }
        if kind == TEXT {
            String::from_utf8(out)
                .map(Inflated::Text)
                .map_err(|_| Error::Frame)
        } else {
            Ok(Inflated::Binary(out))
        }
    }
}

#[cfg(test)]
#[path = "compression_tests.rs"]
mod tests;
