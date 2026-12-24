//! Which machine a source last reached (#937). ssh's config names machines;
//! only a daemon's `environmentId` proves one. Should the two ever disagree,
//! input must not go to another machine unseen: a source that proved one
//! machine refuses a daemon that proves another, until a person who read
//! which one answered accepts that one.
use std::sync::{Mutex, PoisonError};

/// The machine a source proved, and the other one that answered since.
#[derive(Clone, Default)]
pub(super) struct Proof {
    environment: Option<String>,
    refused: Option<String>,
}
impl Proof {
    /// Whether the daemon that proves `environment` is the same machine as
    /// before. The first proof is taken as it comes.
    pub(super) fn holds(&mut self, target: &str, environment: Option<&str>) -> bool {
        let same = self
            .environment
            .as_deref()
            .is_none_or(|known| environment.is_some_and(|other| known.eq_ignore_ascii_case(other)));
        self.refused = environment.filter(|_| !same).map(str::to_owned);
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
    /// A person read that the machine `environment` answered, and uses it.
    /// Only that one: false, and nothing changes, when it is not the one that
    /// was refused last, here or by the last source written `target`.
    pub(super) fn accept(&mut self, target: &str, environment: &str) -> bool {
        let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
        let entry = last.iter_mut().find(|(known, _)| known == target);
        let refused = |proof: &Self| {
            (proof.refused.as_deref()).is_some_and(|other| other.eq_ignore_ascii_case(environment))
        };
        if !refused(self) && !entry.as_ref().is_some_and(|(_, last)| refused(last)) {
            return false;
        }
        *self = Self {
            environment: Some(environment.to_owned()),
            refused: None,
        };
        match entry {
            Some((_, last)) => *last = self.clone(),
            None => last.push((target.to_owned(), self.clone())),
        }
        true
    }
    pub(super) fn environment(&self) -> Option<&str> {
        self.environment.as_deref()
    }
    /// The machine the last source written `target` proved: a new window, or a
    /// new try of the sidebar, starts from there. What was refused is not
    /// passed on: nobody read of it in the new one.
    pub(super) fn last(target: &str) -> Self {
        LAST.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(known, _)| known == target)
            .map(|(_, proof)| Self {
                refused: None,
                ..proof.clone()
            })
            .unwrap_or_default()
    }
}
static LAST: Mutex<Vec<(String, Proof)>> = Mutex::new(Vec::new());
