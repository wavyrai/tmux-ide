//! Asking for input again when the daemon did not answer.
//!
//! Input authority is asked for once, with the presence command. The daemon
//! elects the requester when it handles the request and never offers input
//! later by itself. A request that got no receipt within its deadline (seen in
//! the soak for about 20 s after the daemon closed a stream with 1011
//! "stream-unavailable") therefore left the stream showing frames and taking
//! no keys until it was replaced. The request is now sent again when it
//! lapses, at most [`RETRIES`] times per presence change: with the 2 s
//! deadline that covers 12 s, after which the app replaces the stream.
use super::*;

pub(super) const RETRIES: u8 = 5;

/// Asking for input again when the daemon took it back or refused it, and no
/// other client holds it. The daemon does so while a window belongs to two of
/// its sessions, which is also what it sees for a moment when a window moves
/// from one session to another. It does not offer input when that is over, so
/// the stream showed new output and took no keys until it was replaced
/// (card #1155). A client that has input now keeps it: nothing is asked then.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Reclaim {
    #[default]
    No,
    /// Input was lost or refused; the next poll sets when to ask.
    Wanted { asked: usize },
    /// Ask at `due`.
    At { due: u64, asked: usize },
    /// Asked, the receipt is on its way.
    Asked { asked: usize },
}
/// The wait before each request; the last one repeats. The first leaves time
/// for a client that is taking input over to be seen as its owner.
pub(super) const RECLAIM_MS: [u64; 4] = [250, 500, 1000, 2000];

impl Policy {
    /// After [`Policy::expire`]: one more input request under the new `id`
    /// if `lapsed` holds an input request, the window is still in the
    /// foreground, input is not held and none is being asked for. `None`
    /// when there is nothing to ask again, or the retries are used up.
    pub fn retry_input(
        &mut self,
        lapsed: &[(String, Authority)],
        id: &str,
        now: u64,
    ) -> Result<Option<Command>> {
        if !lapsed.iter().any(|(_, a)| *a == Authority::Input)
            || !self.interactive
            || !self.foreground
            || self.grants.contains_key(&Authority::Input)
            || self.input_pending()
            || self.input_retries >= RETRIES
        {
            return Ok(None);
        }
        let command = self.request_authority(Authority::Input, id, now)?;
        self.input_retries += 1;
        Ok(Some(command))
    }
    fn input_pending(&self) -> bool {
        (self.authorities.values()).any(|p| p.authority == Authority::Input)
    }
    /// Input was held before `self.snapshot` and is not now (`lost`), or was
    /// refused with it.
    pub(super) fn note_input_owner(&mut self, lost: bool, refused: bool) {
        let free = (self.snapshot.as_ref()).is_some_and(|s| s.owners.input.is_none());
        let asked = match self.reclaim {
            Reclaim::Asked { asked } => asked,
            _ => 0,
        };
        if !free || !self.foreground {
            self.reclaim = Reclaim::No;
        } else if refused || (lost && !self.input_pending()) {
            self.reclaim = Reclaim::Wanted { asked };
        }
    }
    /// The input request that is due at `now` under the new `id`, after the
    /// daemon took input back or refused it (see [`Reclaim`]).
    pub fn reclaim_input(&mut self, id: &str, now: u64) -> Result<Option<Command>> {
        let (due, asked) = match self.reclaim {
            Reclaim::Wanted { asked } => {
                let wait = RECLAIM_MS[asked.min(RECLAIM_MS.len() - 1)];
                let due = now.saturating_add(wait);
                self.reclaim = Reclaim::At { due, asked };
                return Ok(None);
            }
            Reclaim::At { due, asked } => (due, asked),
            Reclaim::No | Reclaim::Asked { .. } => return Ok(None),
        };
        if now < due || self.input_pending() {
            return Ok(None);
        }
        let command = self.request_authority(Authority::Input, id, now)?;
        self.reclaim = Reclaim::Asked { asked: asked + 1 };
        Ok(Some(command))
    }
}

#[cfg(test)]
#[path = "authority_retry_tests.rs"]
mod tests;
