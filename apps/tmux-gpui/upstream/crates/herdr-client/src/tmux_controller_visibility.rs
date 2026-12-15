//! Delivery visibility (PM, 17 Nov; owner: visible panes stay live). A pane of
//! a window that is not on screen costs bytes for nothing: it is marked
//! `hidden`, and the daemon sends it nothing until it is marked `visible`
//! again, when its window is shown; the daemon then sends its latest state at
//! once. Until that state is in (at most `REVEAL_MS`), the window being left
//! stays up, so a window shown again never paints a pane's old state. No
//! protocol change: `terminal-delivery-visibility` is in the contract and in
//! every daemon this app talks to.
//!
//! Capability 126 (#975): a stream that offered it names three states. The
//! panes most recently on screen, up to `MAX_WARM_PANES`, are `background`
//! (warm: the daemon keeps them current at a slower pace); every other pane
//! off screen is `hidden`, a status pane the daemon neither subscribes nor
//! seeds. A status pane has no seed, so it is named by its negotiated
//! delivery, and a window shown again waits for its first seed.
use super::*;
use std::collections::BTreeSet;

/// The most the window being left stays up for a revealed pane's fresh state.
/// Past the hold the window is shown with what there is, and the fresh state
/// replaces it when it comes; never a blank window.
pub(super) const REVEAL_MS: u64 = 150;
/// The least hold: one display frame.
pub(super) const FRAME_MS: u64 = 17;
/// An input ACK's round trip counts over the ping's for this long.
const ACK_FRESH_MS: u64 = 10_000;
/// Capability 126: the most warm panes a connection keeps (contracts
/// `TERMINAL_DELIVERY_MAX_WARM_PANES`).
pub(super) const MAX_WARM_PANES: usize = 4;
/// Capability 126: the most panes the recently-on-screen order remembers.
const RECENT_PANES: usize = 32;

#[derive(Default)]
pub(super) struct Visibility {
    /// Per pane: the delivery nonce and what the daemon was last told.
    told: BTreeMap<String, (String, &'static str)>,
    /// Panes shown again: their revision and nonce then (no revision: not
    /// yet seeded, so its first seed is the fresh state), and when.
    revealing: BTreeMap<String, (Option<u64>, String, u64)>,
    /// Capability 126 (#975): the stream offered it.
    many_pane: bool,
    /// Capability 126: each pane's negotiated delivery (generation, nonce).
    pub(super) negotiated: BTreeMap<String, (String, String)>,
    /// Capability 126: panes by when they were last on screen, newest first.
    recent: Vec<String>,
    /// The window was held for a reveal: present it once the reveal settles.
    held: bool,
    /// Inputs on their way, by pane and sequence: when each was sent.
    sent: BTreeMap<(String, u32), u64>,
    /// The last input ACK's round trip, and when it came.
    ack_rtt: Option<(u64, u64)>,
    /// #978: the stream is parked on Home: no pane is on screen or warm.
    parked: bool,
}
impl Visibility {
    pub(super) fn new(many_pane: bool) -> Self {
        Self {
            many_pane,
            ..Self::default()
        }
    }
    /// Capability 126: the panes off screen that stay warm, the most recently
    /// on screen first, up to `MAX_WARM_PANES`.
    fn warm(&mut self, on_screen: &BTreeSet<&str>) -> BTreeSet<String> {
        let mut recent: Vec<String> = on_screen.iter().map(|pane| (*pane).to_owned()).collect();
        recent.extend(
            std::mem::take(&mut self.recent)
                .into_iter()
                .filter(|pane| !on_screen.contains(pane.as_str())),
        );
        recent.truncate(RECENT_PANES);
        self.recent = recent;
        (self.recent.iter())
            .filter(|pane| !on_screen.contains(pane.as_str()))
            .take(MAX_WARM_PANES)
            .cloned()
            .collect()
    }
    pub(super) fn input_sent(&mut self, pane: &str, sequence: u32, now: u64) {
        if self.sent.len() < 256 {
            self.sent.insert((pane.to_owned(), sequence), now);
        }
    }
    pub(super) fn inputs_answered(&mut self, inputs: &[InputCompletion], now: u64) {
        for input in inputs {
            if let Some(sent) = self.sent.remove(&(input.pane.clone(), input.sequence))
                && input.result == tmux_control::InputResult::Ok
            {
                self.ack_rtt = Some((now, now.saturating_sub(sent)));
            }
        }
    }
}

impl Controller {
    /// Tells the daemon which panes are on screen: those of the window that
    /// holds the selected pane. Only changes are sent; a new delivery (new
    /// nonce) starts visible on the daemon's side.
    pub(super) fn follow_visibility(&mut self, now: u64) -> Result<(), Error> {
        if self.retired {
            return Ok(());
        }
        // #978: a parked stream shows nothing: every pane is hidden.
        let parked = self.visibility.parked;
        let on_screen: Option<BTreeSet<&str>> = (self.topology.layouts())
            .values()
            .map(|layout| {
                (layout.panes.iter())
                    .filter_map(|row| row.pane.as_deref())
                    .collect::<BTreeSet<_>>()
            })
            .find(|panes| panes.contains(self.selected.as_str()));
        let on_screen = match on_screen {
            _ if parked => BTreeSet::new(),
            Some(on_screen) => on_screen,
            None => return Ok(()),
        };
        let many = self.visibility.many_pane;
        let warm = if many && !parked {
            let current = &self.current;
            let visibility = &mut self.visibility;
            let negotiated = &visibility.negotiated;
            (visibility.recent)
                .retain(|pane| current.contains_key(pane) || negotiated.contains_key(pane));
            visibility.warm(&on_screen)
        } else {
            BTreeSet::new()
        };
        // Each delivery to name: pane, generation, incarnation, nonce, and its
        // committed revision (none: not yet seeded).
        let mut targets = Vec::new();
        for (pane, committed) in &self.current {
            if committed.snapshot.is_none() {
                continue;
            }
            let identity = &committed.identity;
            // 126: a newer delivery than the committed one is named below.
            if many
                && (self.visibility.negotiated.get(pane))
                    .is_some_and(|(_, nonce)| *nonce != identity.delivery_nonce)
            {
                continue;
            }
            targets.push((
                pane.clone(),
                identity.generation.clone(),
                identity.incarnation.clone(),
                identity.delivery_nonce.clone(),
                Some(identity.canonical_revision),
            ));
        }
        if many {
            for (pane, (generation, nonce)) in &self.visibility.negotiated {
                let seeded = self.current.get(pane).is_some_and(|committed| {
                    committed.snapshot.is_some() && committed.identity.delivery_nonce == *nonce
                });
                // An unseeded delivery has no incarnation yet: the daemon
                // takes the generation in its place (#975).
                if !seeded {
                    targets.push((
                        pane.clone(),
                        generation.clone(),
                        generation.clone(),
                        nonce.clone(),
                        None,
                    ));
                }
            }
        }
        let mut frames = Vec::new();
        for (pane, generation, incarnation, nonce, revision) in targets {
            let state = if on_screen.contains(pane.as_str()) {
                "visible"
            } else if warm.contains(&pane) {
                "background"
            } else {
                "hidden"
            };
            let told = match self.visibility.told.get(&pane) {
                Some((told_nonce, told)) if *told_nonce == nonce => Some(*told),
                // A delivery the daemon has not been told about is visible;
                // with 126 it opened in the state the request named, so it is
                // told once.
                _ => (!many).then_some("visible"),
            };
            if told != Some(state) {
                frames.push((
                    pane.clone(),
                    state,
                    told.is_some(),
                    (revision, nonce.clone()),
                    json!({
                        "type": "terminal-delivery-visibility",
                        "workspaceName": self.policy.workspace(),
                        "pane": pane,
                        "generation": generation,
                        "incarnation": incarnation,
                        "deliveryNonce": nonce,
                        "visibility": state,
                    }),
                ));
            }
            (self.visibility.told).insert(pane, (nonce, told.unwrap_or("")));
        }
        let current = &self.current;
        let negotiated = &self.visibility.negotiated;
        (self.visibility.told)
            .retain(|pane, _| current.contains_key(pane) || negotiated.contains_key(pane));
        for (pane, state, known, (revision, nonce), frame) in frames {
            let command = tmux_stream::Command::from_json(frame.to_string())?;
            if let Err(error) = self.session.try_send(command) {
                self.retire();
                return Err(error.into());
            }
            if let Some((_, told)) = self.visibility.told.get_mut(&pane) {
                *told = state;
            }
            // A pane shown again waits for its fresh state; a delivery told
            // for the first time is not a window shown again.
            if state == "visible" && known {
                self.visibility
                    .revealing
                    .insert(pane, (revision, nonce, now));
            } else if state != "visible" {
                self.visibility.revealing.remove(&pane);
            }
        }
        Ok(())
    }

    /// #978: Home parks the stream instead of retiring it. Every pane is told
    /// `hidden`, and input and geometry are given up with the focus-loss
    /// frames; the socket stays, so Back costs no request and no upgrade.
    pub fn park(&mut self, now: u64) -> Result<(), Error> {
        if self.retired {
            return Err(Error::Retired);
        }
        self.visibility.parked = true;
        let revision = (self.desired_presence.or(self.last_presence)).map_or(0, |(_, rev)| rev);
        self.viewport = None;
        self.geometry_requested = false;
        self.desired_presence = Some((false, revision));
        self.flush_presence(now)?;
        self.follow_visibility(now)
    }
    /// #978: Back to the parked session: its window is shown again (held for
    /// its fresh state as any window shown again is), and the window's focus
    /// is told as it is now.
    pub fn unpark(&mut self, active: bool, revision: u64, now: u64) -> Result<(), Error> {
        if self.retired {
            return Err(Error::Retired);
        }
        self.visibility.parked = false;
        self.desired_presence = Some((active, revision));
        self.flush_presence(now)?;
        self.follow_visibility(now)
    }
    /// #978: whether the stream is parked.
    pub fn parked(&self) -> bool {
        self.visibility.parked
    }
    /// Whether the stream offered capability 126 (#975).
    pub fn many_pane(&self) -> bool {
        self.visibility.many_pane
    }

    /// The link is being probed: keys are better held than sent.
    pub fn link_probing(&self) -> bool {
        self.session.probing()
    }
    /// The connection's round trip in ms: the last input ACK's while keys
    /// flow (fresher), else the stream's last ping; `None` before either.
    fn rtt_ms(&self, now: u64) -> Option<u64> {
        let ack = (self.visibility.ack_rtt)
            .filter(|(at, _)| now.saturating_sub(*at) < ACK_FRESH_MS)
            .map(|(_, rtt)| rtt);
        let ping =
            (self.session.rtt()).map(|rtt| u64::try_from(rtt.as_millis()).unwrap_or(u64::MAX));
        ack.or(ping)
    }
    /// How long a window shown again is held (PM, 17 Nov): twice the round
    /// trip, at least one display frame, at most `REVEAL_MS`; the cap until
    /// the round trip is known. A changed pane's delivery usually lands within
    /// two round trips; an unchanged pane's state is already current.
    pub(super) fn reveal_ms(&self, now: u64) -> u64 {
        self.rtt_ms(now).map_or(REVEAL_MS, |rtt| {
            rtt.saturating_mul(2).clamp(FRAME_MS, REVEAL_MS)
        })
    }
    /// Whether a pane shown again still waits for its fresh state, within
    /// `reveal_ms`.
    pub(super) fn revealing(&mut self, now: u64) -> bool {
        let bound = self.reveal_ms(now);
        let current = &self.current;
        self.visibility
            .revealing
            .retain(|pane, (revision, nonce, since)| {
                let waiting = match revision {
                    Some(revision) => current.get(pane).is_some_and(|committed| {
                        committed.identity.canonical_revision <= *revision
                            && committed.identity.delivery_nonce == *nonce
                    }),
                    // 126: a status pane shown waits for its first seed.
                    None => !current.get(pane).is_some_and(|committed| {
                        committed.snapshot.is_some() && committed.identity.delivery_nonce == *nonce
                    }),
                };
                waiting && now.saturating_sub(*since) < bound
            });
        let revealing = !self.visibility.revealing.is_empty();
        self.visibility.held |= revealing;
        revealing
    }

    /// A window shown again is held for its panes' fresh state: input waits
    /// for it, and keys typed meanwhile are held for the pane then selected.
    pub fn reveal_hold(&self) -> bool {
        !self.visibility.revealing.is_empty()
    }

    /// The window was held for a reveal that has now settled: present again
    /// even with nothing else new.
    pub(super) fn reveal_settled(&mut self, now: u64) -> bool {
        if !self.visibility.held || self.revealing(now) {
            return false;
        }
        self.visibility.held = false;
        true
    }
}

#[cfg(test)]
#[path = "tmux_controller_park_tests.rs"]
mod park_tests;
#[cfg(test)]
#[path = "tmux_controller_visibility_tests.rs"]
mod tests;
