//! Which machine a source last reached (#937). ssh's config names machines;
//! only a daemon's `environmentId` proves one. Should the two ever disagree,
//! input must not go to another machine unseen: a source that proved one
//! machine refuses a daemon that proves another, until a person who was told
//! accepts it.
use std::sync::{Mutex, PoisonError};

/// The machine a source proved, and whether another one has answered since.
#[derive(Clone, Default)]
pub(super) struct Proof {
    environment: Option<String>,
    refused: bool,
}
impl Proof {
    /// Whether the daemon that proves `environment` is the same machine as
    /// before. The first proof is taken as it comes.
    pub(super) fn holds(&mut self, target: &str, environment: Option<&str>) -> bool {
        let same = self.environment.as_deref().is_none_or(|known| {
            environment.is_some_and(|environment| known.eq_ignore_ascii_case(environment))
        });
        self.refused = !same;
        if same && let Some(environment) = environment {
            self.environment = Some(environment.to_owned());
        }
        if self.environment.is_some() {
            let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
            match last.iter_mut().find(|(known, _)| known == target) {
                // Another window's older machine says nothing about this one.
                Some((_, last)) if !same && last.environment != self.environment => {}
                Some((_, last)) => *last = self.clone(),
                None => last.push((target.to_owned(), self.clone())),
            }
        }
        same
    }
    pub(super) fn refused(&self) -> bool {
        self.refused
    }
    /// A person was told of the other machine and connects anyway.
    pub(super) fn accept(&mut self, target: &str) {
        if std::mem::take(&mut self.refused) {
            self.environment = None;
            LAST.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .retain(|(known, _)| known != target);
        }
    }
    /// What the last source written `target` knew: a new window, or a new try
    /// of the sidebar, starts from there.
    pub(super) fn last(target: &str) -> Self {
        LAST.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(known, _)| known == target)
            .map(|(_, proof)| proof.clone())
            .unwrap_or_default()
    }
}
static LAST: Mutex<Vec<(String, Proof)>> = Mutex::new(Vec::new());
