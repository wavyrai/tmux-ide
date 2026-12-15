//! One pane's authenticated terminal transaction. A new connection needs a new receiver.
//! ACKs describe retained canonical state, never GPU presentation.
mod projection;
use crate::tmux_delivery::{self, Snapshot, Store, Update};
pub use projection::ProjectionReceipt;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const CHUNK_BYTES: usize = 256 * 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_REVISION: u64 = (1_u64 << 53) - 1;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("terminal receiver has retired")]
    Retired,
    #[error("invalid terminal negotiation or identity")]
    Identity,
    #[error("terminal delivery ordering mismatch")]
    Ordering,
    /// A new delivery began while another was still open on this pane.
    #[error("terminal delivery overlaps an open delivery")]
    Overlap,
    #[error("terminal transaction exceeds bounds")]
    Bounds,
    #[error("terminal representation hash mismatch")]
    RepresentationHash,
    #[error("invalid terminal envelope")]
    Envelope(#[source] serde_json::Error),
    #[error("invalid canonical terminal update")]
    Canonical(#[from] tmux_delivery::Error),
}
pub type Result<T> = std::result::Result<T, Error>;
impl Error {
    /// A bounded name for logs. Never the wire content behind the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Retired => "delivery-retired",
            Self::Identity => "delivery-identity",
            Self::Ordering => "delivery-ordering",
            Self::Overlap => "delivery-overlap",
            Self::Bounds => "delivery-bounds",
            Self::RepresentationHash => "delivery-hash",
            Self::Envelope(_) => "delivery-envelope",
            Self::Canonical(_) => "delivery-canonical",
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Negotiated {
    pub protocol_version: u32,
    pub encoding: String,
    pub fallback_encoding: Option<String>,
    pub rich_placements: bool,
    pub generation: String,
    pub delivery_nonce: String,
    #[serde(default)]
    pub alternate_screen_projection: Option<String>,
    /// Capability 122: history on demand ("tail-v1").
    #[serde(default)]
    pub partial_history: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Frame {
    Seed,
    Patch,
    Tombstone,
    /// Capability 122: older history rows at the client's revision.
    History,
}
/// Capability 122: the history rows the client does not hold, oldest first.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Commitment {
    rows: usize,
    digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Envelope {
    #[serde(rename = "type")]
    kind: String,
    workspace_name: String,
    semantic_pane_id: String,
    generation: String,
    incarnation: String,
    delivery_nonce: String,
    transaction_id: String,
    performance_trace_id: Option<String>,
    causal_cell_proof: Option<Box<serde_json::value::RawValue>>,
    protocol_version: u32,
    encoding: String,
    frame: Frame,
    base_revision: Option<i64>,
    canonical_revision: u64,
    canonical_state_hash: String,
    representation_hash: String,
    representation_bytes: usize,
    chunk_count: usize,
    canonical_equivalent: bool,
    history: String,
    #[serde(default)]
    history_unloaded: Option<Commitment>,
    rich_placements: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ack {
    #[serde(rename = "type")]
    kind: &'static str,
    pub workspace_name: String,
    pub semantic_pane_id: String,
    pub generation: String,
    pub incarnation: String,
    pub delivery_nonce: String,
    pub transaction_id: String,
    pub canonical_revision: u64,
    pub canonical_state_hash: String,
    pub representation_hash: String,
}

/// The daemon's address for one in-flight delivery: a NACK must name it exactly.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Flight {
    workspace_name: String,
    semantic_pane_id: String,
    generation: String,
    incarnation: String,
    delivery_nonce: String,
    transaction_id: String,
}
/// `terminal.delivery.nack`: the daemon drops this flight and reseeds the pane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Nack {
    #[serde(rename = "type")]
    kind: &'static str,
    pub workspace_name: String,
    pub semantic_pane_id: String,
    pub generation: String,
    pub incarnation: String,
    pub delivery_nonce: String,
    pub transaction_id: String,
    pub reason: &'static str,
    pub applied_revision: i64,
}

/// Capability 122: `terminal.delivery.history-request`, for the newest
/// `max_rows` of the pane's unloaded history.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRequest {
    #[serde(rename = "type")]
    kind: &'static str,
    pub workspace_name: String,
    pub semantic_pane_id: String,
    pub generation: String,
    pub incarnation: String,
    pub delivery_nonce: String,
    pub canonical_revision: u64,
    pub unloaded_rows: usize,
    pub max_rows: usize,
}
impl HistoryRequest {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        workspace: &str,
        pane: &str,
        generation: &str,
        incarnation: &str,
        delivery_nonce: &str,
        canonical_revision: u64,
        unloaded_rows: usize,
        max_rows: usize,
    ) -> Self {
        Self {
            kind: "terminal.delivery.history-request",
            workspace_name: workspace.into(),
            semantic_pane_id: pane.into(),
            generation: generation.into(),
            incarnation: incarnation.into(),
            delivery_nonce: delivery_nonce.into(),
            canonical_revision,
            unloaded_rows,
            max_rows,
        }
    }
}
/// The most rows one history request may ask for.
pub const HISTORY_CHUNK_MAX_ROWS: usize = 2000;

struct Pending {
    envelope: Envelope,
    bytes: Vec<u8>,
    next_chunk: usize,
}

pub struct Receiver {
    negotiated: Negotiated,
    workspace: String,
    pane: String,
    incarnation: Option<String>,
    revision: Option<u64>,
    tombstoned: bool,
    retired: bool,
    store: Store,
    changed_rows: Vec<usize>,
    pending: Option<Pending>,
    partial: Option<projection::Partial>,
    /// The delivery being received; a NACK can name only this one.
    flight: Option<Flight>,
    /// A NACKed transaction whose already-framed chunks may still arrive.
    skip: Option<String>,
}

fn uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok()
}
fn hash(value: &str) -> bool {
    value.len() == 16
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn newer_incarnation(old: &str, new: &str) -> bool {
    let epoch = |v: &str| {
        v.rsplit_once(':').and_then(|(_, n)| {
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            n.parse::<u64>().ok()
        })
    };
    matches!((epoch(old), epoch(new)), (Some(a), Some(b)) if b > a && b <= MAX_REVISION)
}

impl Receiver {
    pub fn new(negotiated: Negotiated, workspace: String, pane: String) -> Result<Self> {
        if negotiated.protocol_version != 1
            || !matches!(
                negotiated.encoding.as_str(),
                "semantic-compact-v1" | "semantic-binary-v1"
            )
            || negotiated
                .alternate_screen_projection
                .as_ref()
                .is_some_and(|s| {
                    s != "deferred-history-v1" || negotiated.encoding != "semantic-binary-v1"
                })
            || negotiated.fallback_encoding.is_some()
            || negotiated
                .partial_history
                .as_ref()
                .is_some_and(|s| s != "tail-v1" || negotiated.alternate_screen_projection.is_some())
            || !uuid(&negotiated.delivery_nonce)
            || negotiated.generation.is_empty()
            || workspace.is_empty()
            || pane.is_empty()
            || workspace.len() > 512
            || pane.len() > 512
            || negotiated.generation.len() > 256
        {
            return Err(Error::Identity);
        }
        Ok(Self {
            negotiated,
            workspace,
            pane,
            incarnation: None,
            revision: None,
            tombstoned: false,
            retired: false,
            store: Store::default(),
            changed_rows: Vec::new(),
            pending: None,
            partial: None,
            flight: None,
            skip: None,
        })
    }
    /// #978: a receiver for a delivery the daemon resumed from a base held
    /// from an earlier stream: it starts at that base, of `incarnation`, so
    /// the daemon's first patch applies to it. A patch on any other base is
    /// an ordering fault, NACKed and reseeded as any other.
    pub fn resumed(
        negotiated: Negotiated,
        workspace: String,
        pane: String,
        incarnation: String,
        store: Store,
    ) -> Result<Self> {
        let mut receiver = Self::new(negotiated, workspace, pane)?;
        if incarnation.is_empty() || incarnation.len() > 256 {
            return Err(Error::Identity);
        }
        receiver.revision = store.revision();
        receiver.incarnation = Some(incarnation);
        receiver.store = store;
        Ok(receiver)
    }
    /// The canonical store, for a resumed delivery's first commit (#978).
    pub(crate) fn store(&self) -> &Store {
        &self.store
    }
    /// After a failed `begin` or `chunk`: name the failed flight in a NACK and start
    /// over from an empty receiver that accepts the daemon's reseed. `None` when the
    /// failure cannot name a flight, or is not the pane's alone; the caller then fails
    /// the whole stream.
    pub fn reseed(&mut self, error: &Error) -> Option<Nack> {
        let reason = match error {
            Error::Ordering => "gap",
            Error::RepresentationHash | Error::Canonical(tmux_delivery::Error::Hash) => {
                "hash-mismatch"
            }
            Error::Canonical(_) => "decode-failed",
            Error::Bounds => "state-too-large",
            // Connection-level faults (design, Option A): a wrong nonce, generation
            // or workspace may mean the wrong stream, and an overlapping flight
            // breaks the one-flight protocol. Neither is retried with a NACK.
            Error::Identity | Error::Overlap | Error::Retired | Error::Envelope(_) => {
                return None;
            }
        };
        let flight = self.flight.take()?;
        let nack = Nack {
            kind: "terminal.delivery.nack",
            applied_revision: self
                .revision
                .and_then(|v| i64::try_from(v).ok())
                .unwrap_or(-1),
            workspace_name: flight.workspace_name,
            semantic_pane_id: flight.semantic_pane_id,
            generation: flight.generation,
            incarnation: flight.incarnation,
            delivery_nonce: flight.delivery_nonce,
            transaction_id: flight.transaction_id.clone(),
            reason,
        };
        let fresh = Self::new(
            self.negotiated.clone(),
            self.workspace.clone(),
            self.pane.clone(),
        )
        .ok()?;
        *self = fresh;
        self.skip = Some(flight.transaction_id);
        Some(nack)
    }

    /// Failed receivers expose no actionable terminal state. Retained external Arcs are preview only.
    pub fn snapshot(&self) -> Option<&Arc<Snapshot>> {
        if self.retired {
            None
        } else {
            self.partial
                .as_ref()
                .and_then(|p| p.store.snapshot())
                .or_else(|| self.store.snapshot())
        }
    }
    pub fn revision(&self) -> Option<u64> {
        if self.retired { None } else { self.revision }
    }
    pub fn incarnation(&self) -> Option<&str> {
        if self.retired {
            None
        } else {
            self.incarnation.as_deref()
        }
    }
    /// Capability 122: a request for the newest `max_rows` (1..=2000) of this
    /// pane's unloaded history at its committed revision. `None` when nothing
    /// is unloaded or the pane has no committed state to name.
    pub fn history_request(&self, max_rows: usize) -> Option<HistoryRequest> {
        if self.retired
            || self.tombstoned
            || self.pending.is_some()
            || !(1..=HISTORY_CHUNK_MAX_ROWS).contains(&max_rows)
        {
            return None;
        }
        let snapshot = self.store.snapshot()?;
        let tmux_delivery::History::Partial(partial) = &snapshot.history else {
            return None;
        };
        if partial.unloaded.rows == 0 {
            return None;
        }
        Some(HistoryRequest::new(
            &self.workspace,
            &self.pane,
            &self.negotiated.generation,
            self.incarnation.as_deref()?,
            &self.negotiated.delivery_nonce,
            self.revision?,
            partial.unloaded.rows,
            max_rows,
        ))
    }
    pub fn changed_rows(&self) -> &[usize] {
        &self.changed_rows
    }
    pub(crate) fn binary(&self) -> bool {
        self.negotiated.encoding == "semantic-binary-v1"
    }
    pub fn pending_bytes(&self) -> usize {
        let projection = self
            .partial
            .as_ref()
            .and_then(|p| p.pending.as_ref())
            .map_or(0, |p| p.envelope.representation_bytes);
        projection
            + self
                .pending
                .as_ref()
                .map_or(0, |p| p.envelope.representation_bytes)
    }
    pub fn retire(&mut self) {
        self.retired = true;
        self.pending = None;
        self.store = Store::default();
        self.partial = None;
    }

    pub fn begin(&mut self, bytes: &[u8]) -> Result<()> {
        let result = self.begin_inner(bytes);
        if result.is_err() {
            self.retire();
        }
        result
    }
    fn begin_inner(&mut self, bytes: &[u8]) -> Result<()> {
        if self.retired {
            return Err(Error::Retired);
        }
        if bytes.len() > 1024 * 1024 {
            return Err(Error::Bounds);
        }
        let e: Envelope = serde_json::from_slice(bytes).map_err(Error::Envelope)?;
        self.skip = None;
        self.flight = Some(Flight {
            workspace_name: e.workspace_name.clone(),
            semantic_pane_id: e.semantic_pane_id.clone(),
            generation: e.generation.clone(),
            incarnation: e.incarnation.clone(),
            delivery_nonce: e.delivery_nonce.clone(),
            transaction_id: e.transaction_id.clone(),
        });
        if self.pending.is_some() || self.projection_pending() {
            return Err(Error::Overlap);
        }
        if e.kind != "terminal.delivery"
            || e.protocol_version != 1
            || e.encoding != self.negotiated.encoding
            || e.generation != self.negotiated.generation
            || e.delivery_nonce != self.negotiated.delivery_nonce
            || e.workspace_name != self.workspace
            || e.semantic_pane_id != self.pane
            || e.rich_placements != self.negotiated.rich_placements
            || !e.canonical_equivalent
            || e.incarnation.is_empty()
            || e.incarnation.len() > 256
            || !uuid(&e.transaction_id)
            || !hash(&e.canonical_state_hash)
            || !hash(&e.representation_hash)
            || e.performance_trace_id.as_ref().is_some_and(|v| !uuid(v))
        {
            return Err(Error::Identity);
        }
        // Diagnostics never participate in input authority or canonical validation.
        let _ = &e.causal_cell_proof;
        if e.representation_bytes > MAX_BYTES
            || e.chunk_count != e.representation_bytes.div_ceil(CHUNK_BYTES).max(1)
            || e.canonical_revision > MAX_REVISION
        {
            return Err(Error::Bounds);
        }
        // Capability 122: every seed, patch and history frame of a stream that
        // negotiated it is partial and carries its commitment; nothing else is.
        let partial = self.negotiated.partial_history.is_some();
        if e.history
            != match e.frame {
                Frame::Tombstone => "not-applicable",
                _ if partial => "partial",
                _ => "complete",
            }
            || e.history_unloaded.is_some() != (e.history == "partial")
            || e.history_unloaded
                .as_ref()
                .is_some_and(|c| c.rows > 1_000_000 || !hash(&c.digest))
        {
            return Err(Error::Identity);
        }
        if let Some(receipt) = self.projection_receipt()
            && (e.frame != Frame::Seed
                || e.incarnation != receipt.incarnation
                || e.canonical_revision < receipt.canonical_revision
                || (e.canonical_revision == receipt.canonical_revision
                    && e.canonical_state_hash != receipt.canonical_state_hash)
                || self.tombstoned)
        {
            return Err(Error::Ordering);
        }
        if e.frame == Frame::History {
            // At the client's revision, never advancing it.
            if self.tombstoned
                || self.incarnation.as_ref() != Some(&e.incarnation)
                || self.revision.is_none()
                || self.revision != Some(e.canonical_revision)
                || e.base_revision != Some(e.canonical_revision as i64)
            {
                return Err(Error::Ordering);
            }
        } else if e.frame == Frame::Seed {
            if e.base_revision.is_some() {
                return Err(Error::Ordering);
            }
            if let Some(old) = &self.incarnation
                && ((old == &e.incarnation && self.tombstoned)
                    || (old != &e.incarnation && !newer_incarnation(old, &e.incarnation))
                    || self.revision.is_some_and(|v| e.canonical_revision <= v))
            {
                return Err(Error::Ordering);
            }
        } else if self.tombstoned
            || self.incarnation.as_ref() != Some(&e.incarnation)
            || self.revision.map(|v| v as i64) != e.base_revision
            || self.revision.is_none()
            || self.revision.is_some_and(|v| e.canonical_revision <= v)
        {
            return Err(Error::Ordering);
        }
        self.pending = Some(Pending {
            bytes: Vec::with_capacity(e.representation_bytes),
            envelope: e,
            next_chunk: 0,
        });
        Ok(())
    }

    pub fn chunk(&mut self, transaction: &str, index: usize, bytes: &[u8]) -> Result<Option<Ack>> {
        let result = self.chunk_inner(transaction, index, bytes);
        if result.is_err() {
            self.retire();
        }
        result
    }
    fn chunk_inner(
        &mut self,
        transaction: &str,
        index: usize,
        bytes: &[u8],
    ) -> Result<Option<Ack>> {
        if self.skip.as_deref() == Some(transaction) {
            return Ok(None);
        }
        if self.retired {
            return Err(Error::Retired);
        }
        let p = self.pending.as_mut().ok_or(Error::Ordering)?;
        let e = &p.envelope;
        let remaining = e.representation_bytes.saturating_sub(p.bytes.len());
        if transaction != e.transaction_id
            || index != p.next_chunk
            || index >= e.chunk_count
            || bytes.len() != CHUNK_BYTES.min(remaining)
        {
            return Err(Error::Ordering);
        }
        p.bytes.extend_from_slice(bytes);
        p.next_chunk += 1;
        if p.next_chunk != e.chunk_count {
            return Ok(None);
        }
        let p = self.pending.take().ok_or(Error::Ordering)?;
        let e = p.envelope;
        if p.bytes.len() != e.representation_bytes
            || tmux_delivery::hash_representation(&p.bytes) != e.representation_hash
        {
            return Err(Error::RepresentationHash);
        }
        let update = match self.negotiated.encoding.as_str() {
            "semantic-binary-v1" => tmux_delivery::decode_binary(&p.bytes)?,
            "semantic-compact-v1" => tmux_delivery::decode_compact(&p.bytes)?,
            _ => return Err(Error::Identity),
        };
        let (frame, base, revision) = match &update {
            Update::Seed { revision, .. } => (Frame::Seed, None, *revision),
            Update::Patch {
                base_revision,
                revision,
                ..
            } => (Frame::Patch, Some(*base_revision as i64), *revision),
            Update::Tombstone {
                base_revision,
                revision,
                ..
            } => (Frame::Tombstone, Some(*base_revision as i64), *revision),
            Update::History { revision, .. } => (Frame::History, Some(*revision as i64), *revision),
        };
        if frame != e.frame || base != e.base_revision || revision != e.canonical_revision {
            return Err(Error::Ordering);
        }
        let unloaded = e
            .history_unloaded
            .as_ref()
            .map(|c| tmux_delivery::DeferredHistory {
                rows: c.rows,
                digest: c.digest.clone(),
            });
        let applied = self
            .store
            .apply_with(update, &e.canonical_state_hash, unloaded)?;
        self.partial = None;
        self.changed_rows = applied.changed_rows;
        self.incarnation = Some(e.incarnation.clone());
        self.revision = Some(revision);
        self.tombstoned = frame == Frame::Tombstone;
        self.flight = None;
        Ok(Some(Ack {
            kind: "terminal.delivery.ack",
            workspace_name: e.workspace_name,
            semantic_pane_id: e.semantic_pane_id,
            generation: e.generation,
            incarnation: e.incarnation,
            delivery_nonce: e.delivery_nonce,
            transaction_id: e.transaction_id,
            canonical_revision: revision,
            canonical_state_hash: e.canonical_state_hash,
            representation_hash: e.representation_hash,
        }))
    }
}

#[cfg(test)]
#[path = "tmux_receiver_partial_tests.rs"]
mod partial_tests;
#[cfg(test)]
#[path = "tmux_receiver_tests.rs"]
mod tests;
