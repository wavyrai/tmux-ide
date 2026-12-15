use super::{Error, Result, hash_snapshot, hash_tombstone, types::*};
use std::{collections::HashSet, sync::Arc};
#[derive(Debug, Default)]
pub struct Store {
    snapshot: Option<Arc<Snapshot>>,
    revision: Option<u64>,
    hash: Option<String>,
}
#[derive(Debug)]
pub struct ApplyResult {
    pub revision: u64,
    pub hash: String,
    pub changed_rows: Vec<usize>,
    pub tombstone: bool,
}
impl Store {
    /// #978: a store at a base held from an earlier stream, which the daemon
    /// resumed this delivery from. The caller has checked `hash` is the
    /// snapshot's; the next patch must name `revision` as its base.
    pub fn resumed(snapshot: Arc<Snapshot>, revision: u64, hash: String) -> Self {
        Self {
            snapshot: Some(snapshot),
            revision: Some(revision),
            hash: Some(hash),
        }
    }
    pub fn snapshot(&self) -> Option<&Arc<Snapshot>> {
        self.snapshot.as_ref()
    }
    pub fn revision(&self) -> Option<u64> {
        self.revision
    }
    pub fn hash(&self) -> Option<&str> {
        self.hash.as_deref()
    }
    /// Stage and verify before publishing any state. Rejected updates retain Arc identity.
    pub fn apply(&mut self, update: Update, expected_hash: &str) -> Result<ApplyResult> {
        self.apply_with(update, expected_hash, None)
    }
    /// `apply` for a stream with capability 122: `unloaded` is the envelope's
    /// commitment to the history rows not sent, on every seed, patch and
    /// history frame of such a stream, and only there.
    pub fn apply_with(
        &mut self,
        update: Update,
        expected_hash: &str,
        unloaded: Option<DeferredHistory>,
    ) -> Result<ApplyResult> {
        if let Update::History { revision, rows } = update {
            return self.apply_history(revision, rows, expected_hash, unloaded);
        }
        let partial = |prior: Option<&Snapshot>| {
            prior.is_some_and(|s| matches!(s.history, History::Partial(_)))
        };
        if matches!(update, Update::Patch { .. })
            && unloaded.is_some() != partial(self.snapshot.as_deref())
        {
            return Err(Error::Invalid("partial history"));
        }
        let revision = update.revision();
        if self.revision.is_some_and(|r| revision <= r)
            || update
                .base_revision()
                .is_some_and(|b| self.revision != Some(b))
        {
            return Err(Error::Revision);
        }
        let (snapshot, changed_rows, hash) = match update {
            Update::Seed { mut snapshot, .. } => {
                if !matches!(snapshot.history, History::Complete(_)) {
                    return Err(Error::Invalid("canonical history unavailable"));
                }
                if let Some(unloaded) = unloaded.clone() {
                    let History::Complete(loaded) = snapshot.history else {
                        return Err(Error::Invalid("partial history"));
                    };
                    snapshot.history = History::Partial(PartialHistory { unloaded, loaded });
                }
                validate(&snapshot)?;
                let changed = (0..snapshot.rows).collect();
                let hash = hash_snapshot(&snapshot);
                (Some(Arc::new(snapshot)), changed, hash)
            }
            Update::Patch { patch, .. } => {
                let prior = self.snapshot.as_ref().ok_or(Error::Revision)?;
                let next = match unloaded.clone() {
                    Some(unloaded) => apply_partial_patch(prior, patch, unloaded)?,
                    None => apply_patch(prior, patch)?,
                };
                let changed = next
                    .grid
                    .iter()
                    .enumerate()
                    .filter_map(|(i, r)| {
                        (!prior.grid.get(i).is_some_and(|old| Arc::ptr_eq(old, r))).then_some(i)
                    })
                    .collect();
                let hash = hash_snapshot(&next);
                (Some(Arc::new(next)), changed, hash)
            }
            Update::Tombstone { reason, .. } => {
                if self.snapshot.is_none() {
                    return Err(Error::Revision);
                }
                if !["pane-closed", "session-restarted", "runtime-disposed"]
                    .contains(&reason.as_str())
                {
                    return Err(Error::Invalid("tombstone"));
                }
                (None, Vec::new(), hash_tombstone(&reason))
            }
            Update::History { .. } => unreachable!("handled above"),
        };
        if hash != expected_hash {
            return Err(Error::Hash);
        }
        let tombstone = snapshot.is_none();
        self.snapshot = snapshot;
        self.revision = Some(revision);
        self.hash = Some(hash.clone());
        Ok(ApplyResult {
            revision,
            hash,
            changed_rows,
            tombstone,
        })
    }
}
impl Store {
    /// Capability 122: prepend the newest unloaded rows after proving them
    /// against the held commitment: the old commitment must be the new one
    /// extended by exactly these rows. The revision and the canonical state
    /// stay as they are.
    fn apply_history(
        &mut self,
        revision: u64,
        rows: Vec<Arc<Row>>,
        expected_hash: &str,
        unloaded: Option<DeferredHistory>,
    ) -> Result<ApplyResult> {
        let next_unloaded = unloaded.ok_or(Error::Invalid("partial history"))?;
        if self.revision != Some(revision) || self.hash.as_deref() != Some(expected_hash) {
            return Err(Error::Revision);
        }
        let prior = self.snapshot.as_ref().ok_or(Error::Revision)?;
        let History::Partial(held) = &prior.history else {
            return Err(Error::Invalid("partial history"));
        };
        if rows.is_empty()
            || next_unloaded.rows.checked_add(rows.len()) != Some(held.unloaded.rows)
            || super::hash::concat_rows_hash(&next_unloaded.digest, &rows).as_deref()
                != Some(held.unloaded.digest.as_str())
        {
            return Err(Error::Invalid("history chunk"));
        }
        let mut next = Snapshot::clone(prior);
        next.history = History::Partial(PartialHistory {
            unloaded: next_unloaded,
            loaded: held.loaded.prepend(rows),
        });
        validate(&next)?;
        let hash = hash_snapshot(&next);
        if hash != expected_hash {
            return Err(Error::Hash);
        }
        self.snapshot = Some(Arc::new(next));
        Ok(ApplyResult {
            revision,
            hash,
            changed_rows: Vec::new(),
            tombstone: false,
        })
    }
}
/// A patch to a partial history: `trim` counts loaded rows only (the daemon
/// takes the unloaded part itself), and the commitment never grows.
fn apply_partial_patch(prior: &Snapshot, p: Patch, unloaded: DeferredHistory) -> Result<Snapshot> {
    let History::Partial(held) = &prior.history else {
        return Err(Error::Invalid("partial history"));
    };
    if p.history.is_some() || unloaded.rows > held.unloaded.rows {
        return Err(Error::Invalid("partial history"));
    }
    let mut complete = Snapshot::clone(prior);
    complete.history = History::Complete(held.loaded.clone());
    let mut next = apply_patch_inner(&complete, p, None)?;
    let History::Complete(loaded) = next.history else {
        return Err(Error::Invalid("partial history"));
    };
    next.history = History::Partial(PartialHistory { unloaded, loaded });
    validate(&next)?;
    Ok(next)
}
/// The rows digest of no rows: the fold's start.
const EMPTY_DIGEST: &str = "0000000000000000";
/// History rows a snapshot may hold. The daemon holds what tmux's
/// history-limit keeps, and a partial history's loaded rows grow with output,
/// so this is well above the scrollback's 10,000 rows: a pane with a larger
/// history-limit keeps streaming.
pub const MAX_HISTORY_ROWS: usize = 50_000;
/// Row memory ([`Row::heap_bytes`]) a snapshot's grid and history may hold.
pub const MAX_ROW_BYTES: usize = 64 * 1024 * 1024;
pub(super) fn validate(s: &Snapshot) -> Result<()> {
    if s.cols == 0
        || s.rows == 0
        || s.cols > 4096
        || s.rows > 4096
        || s.grid.len() != s.rows
        || s.grid.len().saturating_mul(s.cols) > 1_000_000
        || match &s.history {
            History::Complete(rows) => rows.len() > MAX_HISTORY_ROWS,
            History::Deferred(h) => {
                !s.modes.alternate_screen
                    || h.rows > 10000
                    || h.digest.len() != 16
                    || !h
                        .digest
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            }
            History::Partial(p) => {
                p.loaded.len() > MAX_HISTORY_ROWS
                    || p.unloaded.rows > 1_000_000
                    || super::hash::concat_rows_hash(&p.unloaded.digest, &[]).is_none()
                    // Nothing unloaded is the digest of no rows, or a forged
                    // chain of chunks could end in a commitment that hides
                    // wrong rows behind a matching hash (#435 review).
                    || (p.unloaded.rows == 0 && p.unloaded.digest != EMPTY_DIGEST)
            }
        }
    {
        return Err(Error::Invalid("snapshot bounds"));
    }
    // History rows keep their width and memory as they change, so a patch
    // visits only its own rows here.
    let history = s.history.materialized();
    if history.is_some_and(|h| !h.is_empty() && h.width() != Some(s.cols)) {
        return Err(Error::Invalid("snapshot row width"));
    }
    let mut bytes = history.map_or(0, Rows::heap_bytes);
    for row in &s.grid {
        if row.len() != s.cols {
            return Err(Error::Invalid("snapshot row width"));
        }
        bytes = bytes.saturating_add(row.heap_bytes());
    }
    if bytes > MAX_ROW_BYTES {
        return Err(Error::Invalid("snapshot bounds"));
    }
    if s.cursor.x >= s.cols || s.cursor.y >= s.rows {
        return Err(Error::Invalid("cursor bounds"));
    }
    if s.placements.len() > 4096
        || s.placements.iter().any(|p| {
            p.rows == 0
                || p.columns == 0
                || p.row.checked_add(p.rows).is_none_or(|n| n > s.rows)
                || p.column.checked_add(p.columns).is_none_or(|n| n > s.cols)
        })
    {
        return Err(Error::Invalid("placement bounds"));
    }
    Ok(())
}
fn apply_patch(prior: &Snapshot, p: Patch) -> Result<Snapshot> {
    if !matches!(prior.history, History::Complete(_)) {
        return Err(Error::Invalid("canonical history unavailable"));
    }
    apply_patch_inner(prior, p, None)
}
pub(super) fn apply_projection_patch(
    prior: &Snapshot,
    p: Patch,
    history: DeferredHistory,
) -> Result<Snapshot> {
    if !matches!(prior.history, History::Deferred(_))
        || p.history.is_some()
        || p.history_delta.is_some()
        || p.scroll.is_some_and(|(_, into_history)| into_history)
    {
        return Err(Error::Invalid("projection history"));
    }
    apply_patch_inner(prior, p, Some(history))
}
fn apply_patch_inner(
    prior: &Snapshot,
    p: Patch,
    deferred: Option<DeferredHistory>,
) -> Result<Snapshot> {
    let p = resolve_scroll(prior, p)?;
    if p.history.is_some() && p.history_delta.is_some() {
        return Err(Error::Invalid("conflicting history"));
    }
    let (cols, rows) = p.dimensions.unwrap_or((prior.cols, prior.rows));
    if cols == 0 || rows == 0 || cols > 4096 || rows > 4096 {
        return Err(Error::Invalid("dimension bounds"));
    }
    let mut grid = if cols == prior.cols && rows == prior.rows {
        prior.grid.clone()
    } else {
        let blank = Arc::new(Row::new(
            vec![
                Cell {
                    grapheme: Arc::from(" "),
                    width: 1,
                    foreground: Color::Default,
                    background: Color::Default,
                    attributes: 0
                };
                cols
            ],
            false,
        ));
        (0..rows)
            .map(|i| {
                prior
                    .grid
                    .get(i)
                    .filter(|r| r.len() == cols)
                    .cloned()
                    .unwrap_or_else(|| blank.clone())
            })
            .collect()
    };
    let mut seen = HashSet::new();
    for (i, row) in p.rows {
        if i >= rows || !seen.insert(i) || row.len() != cols {
            return Err(Error::Invalid("dirty row"));
        }
        grid[i] = row;
    }
    let history = if let Some(h) = deferred {
        History::Deferred(h)
    } else if let Some(h) = p.history {
        History::from(h)
    } else if let Some((trim, append)) = p.history_delta {
        let prior_history = prior
            .history
            .materialized()
            .ok_or(Error::Invalid("history unavailable"))?;
        if trim > prior_history.len() {
            return Err(Error::Invalid("history trim"));
        }
        History::Complete(prior_history.trim_append(trim, append))
    } else {
        prior.history.clone()
    };
    let next = Snapshot {
        cols,
        rows,
        grid,
        history,
        cursor: p.cursor.unwrap_or_else(|| prior.cursor.clone()),
        modes: p.modes.unwrap_or_else(|| prior.modes.clone()),
        placements: p.placements.unwrap_or_else(|| prior.placements.clone()),
        bootstrap: p.bootstrap.unwrap_or_else(|| prior.bootstrap.clone()),
    };
    validate(&next)?;
    Ok(next)
}
/// Capability 126 (#975): the plain patch a scroll patch stands for. Every
/// row a scroll brings in at the bottom must be named; every other unnamed
/// row is the held row `up` below it, and with `into_history` the rows that
/// left the top join history ahead of the patch's own appended rows.
fn resolve_scroll(prior: &Snapshot, mut p: Patch) -> Result<Patch> {
    let Some((up, into_history)) = p.scroll.take() else {
        return Ok(p);
    };
    let rows = prior.rows;
    if p.dimensions.is_some()
        || p.history.is_some()
        || up == 0
        || up >= rows
        || prior.grid.len() != rows
    {
        return Err(Error::Invalid("scroll"));
    }
    let mut named = std::collections::BTreeMap::new();
    for (i, row) in std::mem::take(&mut p.rows) {
        if i >= rows || named.insert(i, row).is_some() {
            return Err(Error::Invalid("dirty row"));
        }
    }
    if (rows - up..rows).any(|i| !named.contains_key(&i)) {
        return Err(Error::Invalid("scroll row"));
    }
    p.rows = (0..rows)
        .map(|i| {
            let row = named
                .remove(&i)
                .unwrap_or_else(|| prior.grid[i + up].clone());
            (i, row)
        })
        .collect();
    if into_history {
        let moved = prior.grid[..up].to_vec();
        p.history_delta = Some(match p.history_delta.take() {
            Some((trim, append)) => (trim, moved.into_iter().chain(append).collect()),
            None => (0, moved),
        });
    }
    Ok(p)
}
