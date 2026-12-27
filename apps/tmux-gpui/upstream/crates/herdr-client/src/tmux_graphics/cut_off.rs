//! A pane the daemon cuts off (`pane-fault`) and opens again, maybe as a new
//! incarnation. Its graphics start over. The daemon can still be sending an
//! image it began before the cut-off: those pieces are dropped, because their
//! frames name the pane and not the incarnation they came from.
use super::{Graphics, MAX_HELD, Pane};
use std::collections::BTreeSet;

#[derive(Default, PartialEq, Eq)]
enum Stage {
    #[default]
    Open,
    /// No delivery: every graphics frame for the pane is an old one.
    CutOff,
    /// A new delivery, whose graphics state has not arrived yet.
    Reopened,
}
#[derive(Default)]
pub(super) struct CutOff {
    stage: Stage,
    /// The pane was cut off before, so old frames can still arrive.
    happened: bool,
    /// Images whose transfer the cut-off interrupted. Their later pieces are
    /// dropped, until the image starts again from its first byte. Another
    /// pane's too: it can be sending the same image, whose start was ignored.
    interrupted: BTreeSet<String>,
}
impl CutOff {
    /// Whether a graphics state belongs to the pane's current delivery.
    pub fn takes_state(&mut self) -> bool {
        if self.stage == Stage::CutOff {
            return false;
        }
        self.stage = Stage::Open;
        true
    }
    /// Whether an image frame is a late one, sent for the old delivery.
    pub fn late(&self) -> bool {
        self.stage != Stage::Open
    }
    /// Whether this piece continues an interrupted transfer.
    pub fn drops_piece(&mut self, digest: &str, offset: usize) -> bool {
        if self.late() {
            self.interrupt(digest.to_owned());
            return true;
        }
        if offset == 0 {
            self.interrupted.remove(digest);
        }
        self.interrupted.contains(digest)
    }
    fn interrupt(&mut self, digest: String) {
        if self.interrupted.len() < MAX_HELD {
            self.interrupted.insert(digest);
        }
    }
}
impl Graphics {
    /// The pane has no delivery any more. Returns the images that were not
    /// complete: their bytes so far are void, and others may ask for them.
    pub fn cut_off(&mut self, pane_id: &str) -> Vec<String> {
        let Some(pane) = self.panes.get_mut(pane_id) else {
            return Vec::new();
        };
        let old = std::mem::take(pane);
        pane.cut_off = old.cut_off;
        pane.cut_off.stage = Stage::CutOff;
        pane.cut_off.happened = true;
        let mut gone = BTreeSet::new();
        for (digest, partial) in &self.partials {
            if partial.pane == pane_id {
                gone.insert(digest.clone());
            }
        }
        let interrupted = gone.clone();
        // Asked for and not begun: the daemon forgot the request.
        for image in old.state.iter().flat_map(|state| &state.images) {
            if !self.partials.contains_key(&image.digest)
                && (self.held.get(&image.digest)).is_some_and(|held| !held.complete)
            {
                gone.insert(image.digest.clone());
            }
        }
        for pane in self.panes.values_mut() {
            for digest in &interrupted {
                pane.cut_off.interrupt(digest.clone());
            }
        }
        let gone = gone.into_iter().collect::<Vec<_>>();
        self.missing(&gone);
        gone
    }
    /// The pane has a delivery again. Nothing to do when it was not cut off.
    pub fn reopened(&mut self, pane_id: &str) {
        if let Some(pane) = self.panes.get_mut(pane_id)
            && pane.cut_off.stage == Stage::CutOff
        {
            pane.cut_off.stage = Stage::Reopened;
        }
    }
    pub(super) fn late(&self, pane_id: &str) -> bool {
        (self.panes.get(pane_id)).is_some_and(|pane| pane.cut_off.late())
    }
}
impl Pane {
    /// Waits for its first state or commit since a cut-off.
    pub(super) fn starts_over(&self) -> bool {
        self.cut_off.late() || (self.cut_off.happened && self.incarnation.is_none())
    }
}
