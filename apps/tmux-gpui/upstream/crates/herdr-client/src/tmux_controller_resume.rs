//! #978: what a dropped capability 126 stream leaves for the next stream to
//! the same daemon instance. When the controller retires, each committed
//! pane's base (delivery nonce, incarnation, revision, hash and snapshot) and
//! the viewport it asked for are held for [`HOLD`]. The next issue to the
//! same generation names the bases as `stream.manyPane.resume`; a delivery
//! the daemon says it resumed starts from the held store, so its first patch
//! applies to it, and anything else is seeded as before. The new controller
//! starts with the held viewport as already sent.
//!
//! One process-wide table, because the loop that retires a stream, the
//! worker that issues the next one and the session that receives it are
//! three threads. Keyed by daemon generation and workspace; a few entries.
use crate::{
    tmux_controller::CellPixels,
    tmux_delivery::{Snapshot, Store, hash_snapshot},
    tmux_native_session::{CommittedIdentity, CommittedPane},
};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// How long a dropped stream's bases are held: the daemon keeps its side as
/// long (contracts, #978).
pub(crate) const HOLD: Duration = Duration::from_secs(60);
/// The most dropped streams held at once. Tests hold one per test, in
/// parallel, so they get room for all.
const STREAMS: usize = if cfg!(test) { 64 } else { 4 };

/// One pane's acknowledged base.
#[derive(Clone)]
pub(crate) struct Base {
    pub(crate) delivery_nonce: String,
    pub(crate) incarnation: String,
    pub(crate) revision: u64,
    pub(crate) hash: String,
    pub(crate) snapshot: Arc<Snapshot>,
}
/// The viewport a dropped stream had asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Viewport {
    pub(crate) cols: u16,
    pub(crate) rows: u16,
    pub(crate) cell_pixels: Option<CellPixels>,
}
struct Held {
    generation: String,
    workspace: String,
    bases: BTreeMap<String, Base>,
    viewport: Option<Viewport>,
    at: Instant,
    /// Deliveries resumed from a base, by pane and new nonce, until the
    /// controller takes them as committed.
    landed: BTreeMap<(String, String), Arc<CommittedPane>>,
}
static HELD: Mutex<Vec<Held>> = Mutex::new(Vec::new());

fn with<T>(f: impl FnOnce(&mut Vec<Held>) -> T) -> Option<T> {
    let mut held = HELD.lock().ok()?;
    held.retain(|entry| entry.at.elapsed() < HOLD);
    Some(f(&mut held))
}
fn entry<'a>(held: &'a mut [Held], generation: &str, workspace: &str) -> Option<&'a mut Held> {
    (held.iter_mut()).find(|entry| entry.generation == generation && entry.workspace == workspace)
}

/// A retired stream's bases and viewport, replacing what was held for the
/// same generation and workspace.
pub(crate) fn hold(
    generation: &str,
    workspace: &str,
    bases: BTreeMap<String, Base>,
    viewport: Option<Viewport>,
) {
    with(|held| {
        held.retain(|entry| entry.generation != generation || entry.workspace != workspace);
        if held.len() >= STREAMS {
            held.remove(0);
        }
        held.push(Held {
            generation: generation.to_owned(),
            workspace: workspace.to_owned(),
            bases,
            viewport,
            at: Instant::now(),
            landed: BTreeMap::new(),
        });
    });
}

/// The cursors an issue to `generation` names: only bases held from a
/// stream of that same daemon instance and workspace. The daemon takes each
/// pane's own and ignores the rest.
pub(crate) fn cursors(generation: &str, workspace: &str) -> Vec<serde_json::Value> {
    with(|held| {
        let Some(entry) = entry(held, generation, workspace) else {
            return Vec::new();
        };
        (entry.bases.iter())
            .map(|(pane, base)| {
                serde_json::json!({
                    "pane": pane,
                    "deliveryNonce": base.delivery_nonce,
                    "incarnation": base.incarnation,
                    "revision": base.revision,
                    "hash": base.hash,
                })
            })
            .collect()
    })
    .unwrap_or_default()
}

/// The held base the daemon resumed `pane` from, taken: only when the
/// revision and hash it names are the held ones and the held snapshot still
/// hashes to them. Its store, at that revision, and its incarnation.
pub(crate) fn take(
    generation: &str,
    workspace: &str,
    pane: &str,
    revision: u64,
    hash: &str,
) -> Option<(String, Store)> {
    with(|held| {
        let entry = entry(held, generation, workspace)?;
        let base = entry.bases.remove(pane)?;
        (base.revision == revision && base.hash == hash && hash_snapshot(&base.snapshot) == hash)
            .then(|| {
                let store = Store::resumed(Arc::clone(&base.snapshot), revision, hash.to_owned());
                (base.incarnation, store)
            })
    })
    .flatten()
}

/// A delivery resumed from a held base: committed as `pane`'s state under
/// its new nonce, for the controller to take ([`landed`]).
pub(crate) fn land(
    generation: &str,
    workspace: &str,
    pane: &str,
    delivery_nonce: &str,
    incarnation: &str,
    store: &Store,
) {
    let (Some(snapshot), Some(revision), Some(hash)) =
        (store.snapshot(), store.revision(), store.hash())
    else {
        return;
    };
    let committed = Arc::new(CommittedPane {
        snapshot: Some(Arc::clone(snapshot)),
        identity: Arc::new(CommittedIdentity {
            generation: generation.to_owned(),
            incarnation: incarnation.to_owned(),
            delivery_nonce: delivery_nonce.to_owned(),
            canonical_revision: revision,
            canonical_state_hash: hash.to_owned(),
        }),
    });
    with(|held| {
        if let Some(entry) = entry(held, generation, workspace) {
            (entry.landed).insert((pane.to_owned(), delivery_nonce.to_owned()), committed);
        }
    });
}

/// The committed state of `pane`'s delivery `delivery_nonce`, when it was
/// resumed from a held base. Taken once.
pub(crate) fn landed(
    generation: &str,
    workspace: &str,
    pane: &str,
    delivery_nonce: &str,
) -> Option<Arc<CommittedPane>> {
    with(|held| {
        let entry = entry(held, generation, workspace)?;
        (entry.landed).remove(&(pane.to_owned(), delivery_nonce.to_owned()))
    })
    .flatten()
}

/// The viewport a new controller treats as already sent: the one the
/// dropped 126 stream to the same daemon instance had asked for.
pub(crate) fn at_spawn(many_pane: bool, generation: &str, workspace: &str) -> Option<Viewport> {
    many_pane.then(|| viewport(generation, workspace)).flatten()
}
/// The viewport the dropped stream to `generation` had asked for.
pub(crate) fn viewport(generation: &str, workspace: &str) -> Option<Viewport> {
    with(|held| entry(held, generation, workspace).and_then(|entry| entry.viewport.clone()))
        .flatten()
}

impl super::Controller {
    /// What this 126 stream leaves for the next stream to the same daemon
    /// instance as it retires: each committed pane's base, and the viewport
    /// it asked for.
    pub(super) fn hold_for_resume(&self) {
        if !self.many_pane() || self.current.is_empty() {
            return;
        }
        let bases = (self.current.iter())
            .filter_map(|(pane, committed)| {
                let identity = &committed.identity;
                let base = Base {
                    delivery_nonce: identity.delivery_nonce.clone(),
                    incarnation: identity.incarnation.clone(),
                    revision: identity.canonical_revision,
                    hash: identity.canonical_state_hash.clone(),
                    snapshot: Arc::clone(committed.snapshot.as_ref()?),
                };
                Some((pane.clone(), base))
            })
            .collect();
        let viewport = self.asked_viewport.map(|(cols, rows)| Viewport {
            cols,
            rows,
            cell_pixels: self.sent_cell_pixels.clone(),
        });
        hold(&self.stream.0, &self.stream.1, bases, viewport);
    }
    /// The daemon resumed a pane from a held base: the held viewport and
    /// cell pixels are now what it has, and count as sent.
    pub(super) fn confirm_resume(&mut self) {
        if self.resume_confirmed {
            return;
        }
        self.resume_confirmed = true;
        if self.sent_cell_pixels.is_none() {
            self.sent_cell_pixels =
                (self.held_viewport.as_ref()).and_then(|held| held.cell_pixels.clone());
        }
    }
    /// Deliveries the daemon resumed from a held base, by pane. A pane with
    /// no update this poll takes its held state as the update, as a seed
    /// would be; it is in the second map, to be committed once the poll has
    /// bound its lifetime. The first names every resumed pane.
    pub(super) fn take_resumed(
        &self,
        panes: &mut BTreeMap<String, crate::tmux_native_session::PaneUpdate>,
    ) -> BTreeMap<String, Option<Arc<CommittedPane>>> {
        let mut resumed = BTreeMap::new();
        if !self.many_pane() {
            return resumed;
        }
        for (pane, (_, nonce)) in &self.visibility.negotiated {
            if (self.current.get(pane))
                .is_some_and(|committed| committed.identity.delivery_nonce == *nonce)
            {
                continue;
            }
            let Some(committed) = landed(&self.stream.0, &self.stream.1, pane, nonce) else {
                continue;
            };
            if panes.contains_key(pane) {
                resumed.insert(pane.clone(), None);
                continue;
            }
            let rows = committed
                .snapshot
                .as_ref()
                .map_or(0, |snapshot| snapshot.rows);
            panes.insert(
                pane.clone(),
                crate::tmux_native_session::PaneUpdate {
                    identity: Arc::clone(&committed.identity),
                    snapshot: committed.snapshot.clone(),
                    changed_rows: (0..rows).collect(),
                },
            );
            resumed.insert(pane.clone(), Some(committed));
        }
        resumed
    }
}

#[cfg(test)]
#[path = "tmux_controller_resume_tests.rs"]
mod tests;
