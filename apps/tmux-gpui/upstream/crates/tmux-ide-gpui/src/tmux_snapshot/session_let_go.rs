//! Sessions that are being renamed, for every window of this app.
//!
//! A daemon keeps the old name of a session for as long as one stream of it
//! is open, and gives nobody a stream of the new one until then (2.9.33). So
//! all windows let go of it, and come back when it has its name.
use herdr_client::tmux_handoff::ServerScope;
use std::collections::BTreeSet;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread::Thread;

struct Shared {
    held: Vec<(ServerScope, String)>,
    /// What to wake when that changes.
    windows: Vec<Thread>,
    /// The streams this app asked for, as a daemon names them.
    streams: BTreeSet<String>,
}
static SHARED: Mutex<Shared> = Mutex::new(Shared {
    held: Vec::new(),
    windows: Vec::new(),
    streams: BTreeSet::new(),
});
fn shared() -> MutexGuard<'static, Shared> {
    SHARED.lock().unwrap_or_else(PoisonError::into_inner)
}
fn wake(shared: &Shared) {
    for window in &shared.windows {
        window.unpark();
    }
}

/// While it lives no window of this app opens the session.
pub(super) struct Hold(ServerScope, String);
/// `None` while another window renames it.
pub(super) fn hold(scope: &ServerScope, live: &str) -> Option<Hold> {
    let mut shared = shared();
    if (shared.held.iter()).any(|(s, l)| s == scope && l == live) {
        return None;
    }
    shared.held.push((scope.clone(), live.to_owned()));
    wake(&shared);
    Some(Hold(scope.clone(), live.to_owned()))
}
pub(super) fn held(scope: &ServerScope, live: &str) -> bool {
    (shared().held.iter()).any(|(s, l)| s == scope && l == live)
}
impl Drop for Hold {
    fn drop(&mut self) {
        let mut shared = shared();
        shared.held.retain(|(s, l)| *s != self.0 || *l != self.1);
        wake(&shared);
    }
}

/// The window that runs on this thread, for as long as it does.
pub(super) struct Listening(());
pub(super) fn listen() -> Listening {
    shared().windows.push(std::thread::current());
    Listening(())
}
impl Drop for Listening {
    fn drop(&mut self) {
        let this = std::thread::current().id();
        shared().windows.retain(|window| window.id() != this);
    }
}

pub(super) fn own_stream(client: &str) {
    shared().streams.insert(client.to_owned());
}
/// Whether something that isn't this app has a stream among `clients`.
pub(super) fn others<'a>(mut clients: impl Iterator<Item = &'a str>) -> bool {
    let shared = shared();
    clients.any(|client| !shared.streams.contains(client))
}

#[cfg(test)]
#[path = "session_let_go_tests.rs"]
mod tests;
