//! Card #885: one session's change touches only that session's rows.
//!
//! A changed set of observed sessions (a session created or ended anywhere, a
//! machine away or back, a session switch) used to mark every slot loading,
//! which blanked every machine's agent rows to "Discovering agents…". Now each
//! session keeps its slot while it is the same session of the same daemon:
//! the same machine, catalog identity, tmux server generation, live session
//! and workspace. A new daemon identity or server generation keeps nothing
//! (`browser_native_local_drop.rs`). A machine that is away keeps its rows as
//! last known, not clickable, until it answers and they are read again.
use super::*;

/// The same session of the same daemon: its observation still describes it.
fn same_session(was: &Context, is: &Context) -> bool {
    was.machine == is.machine
        && was.catalog_identity == is.catalog_identity
        && was.scope == is.scope
        && was.live == is.live
        && was.workspace == is.workspace
}
fn fresh(context: Context) -> Slot {
    Slot {
        observed: if context.workspace.is_some() && context.readable {
            Observed::Loading
        } else {
            Observed::Failed
        },
        context,
        epoch: None,
        last_known: false,
    }
}
impl Slot {
    fn readable(&self) -> bool {
        self.context.workspace.is_some() && self.context.readable
    }
    /// The session needs a read: it is new, or its rows are last known.
    fn unread(&self) -> bool {
        self.readable() && (matches!(self.observed, Observed::Loading) || self.last_known)
    }
}
impl Gate {
    /// Builds the slots for `self.contexts`, keeping each unchanged session's
    /// observation. Whether any session needs a read.
    pub(super) fn keep_slots(&mut self) -> bool {
        let mut old = std::mem::take(&mut self.slots);
        self.slots = self
            .contexts
            .iter()
            .cloned()
            .map(|context| {
                let kept = old
                    .iter()
                    .position(|slot| same_session(&slot.context, &context))
                    .map(|index| old.swap_remove(index));
                let readable = context.workspace.is_some() && context.readable;
                match kept {
                    Some(Slot {
                        context: was,
                        observed: Observed::Ready(value),
                        epoch,
                        last_known,
                    }) if readable || context.reconnecting => Slot {
                        // Another route to the same daemon: the rows stay,
                        // last known until this route reads them again.
                        last_known: last_known
                            || !readable
                            || !was.readable
                            || was.incarnation != context.incarnation,
                        context,
                        observed: Observed::Ready(value),
                        epoch,
                    },
                    _ => fresh(context),
                }
            })
            .collect();
        self.slots.iter().any(Slot::unread)
    }
    /// Before a read: a session that can't be read is failed, unless its
    /// machine is away and its rows are kept as last known.
    pub(super) fn refresh_slots(&mut self) {
        for slot in &mut self.slots {
            if !slot.readable() {
                if slot.context.reconnecting && matches!(slot.observed, Observed::Ready(_)) {
                    slot.last_known = true;
                } else {
                    slot.observed = Observed::Failed;
                    slot.epoch = None;
                }
            } else if !matches!(slot.observed, Observed::Ready(_)) {
                slot.observed = Observed::Loading;
            }
        }
    }
    /// Whether session `key` needs a read.
    pub(super) fn unread(&self, key: &str) -> bool {
        self.slots
            .iter()
            .any(|slot| slot.context.key == key && slot.unread())
    }
    /// The reads of the next batch: every readable session, or with
    /// `partial` only those that need a read.
    pub(super) fn requests(&self, partial: bool) -> Vec<AgentObservationRequest> {
        self.contexts
            .iter()
            .filter_map(|context| {
                if !context.readable || (partial && !self.unread(&context.key)) {
                    return None;
                }
                Some(AgentObservationRequest {
                    key: context.key.clone(),
                    catalog_identity: context.catalog_identity.clone(),
                    source: self.sources.get(&context.machine)?.clone(),
                    scope: context.scope.clone(),
                    live_session_id: context.live.clone(),
                    workspace_name: context.workspace.clone()?,
                })
            })
            .collect()
    }
    /// Whether any session is read on the periodic timer.
    pub(super) fn periodic(&self) -> bool {
        self.contexts
            .iter()
            .any(|c| c.workspace.is_some() && c.readable)
    }
    /// Opening another session of this daemon (card #885): reads stop, but
    /// the rows stay, so the next configuration keeps every unchanged session
    /// and the sidebar never reloads. A read cut short is done again in full.
    pub(in super::super) fn detach(&mut self) {
        self.reread_all |= self.cycle;
        self.pool.cancel();
        self.picker.cancel();
        self.workspace_scope = None;
        self.machine_filter = None;
        self.extra_sessions = 0;
        self.clear_controls();
        self.enabled = false;
        self.partial = false;
        self.cycle = false;
        self.due = None;
    }
}
