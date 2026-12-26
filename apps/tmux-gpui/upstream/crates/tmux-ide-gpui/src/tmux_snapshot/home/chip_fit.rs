//! What a session row's agent chips say in the width they have (#1028). It is
//! worked out from the words' own widths, so a cut name is as wide as what is
//! left of it. A state is never cut.
use super::fleet::CHIP_NAME_MAX;
use super::*;
use crate::tmux_snapshot::{agent_indicator, cut};

/// A chip's mark, a chat's badged one included: 12 pt.
pub(super) const MARK: f32 = 12.;
/// The room between two chips.
pub(super) const BETWEEN: f32 = lattice::SNUG;
/// The room between a chip's parts, and at its two ends.
pub(super) const PARTS: f32 = lattice::TIGHT;
pub(super) const START: f32 = lattice::SNUG;
pub(super) const END: f32 = lattice::GAP;
const BORDERS: f32 = 2.;
pub(super) const NEEDS_INPUT: &str = "· Needs input";

/// An agent as its chip shows it.
pub(super) struct Shown<'a> {
    pub agent: &'a browser::home_agents::Row,
    pub unavailable: bool,
    pub last_known: bool,
}

impl Shown<'_> {
    pub fn asks(&self) -> bool {
        agent_indicator::state_label(self.agent, self.unavailable) == "Needs input"
    }
    /// What follows "Needs input": the permission a chat waits on, which
    /// starts with its colon, and that the state may be old.
    fn after(&self) -> String {
        let mut after = String::new();
        if let Some(text) = agent_indicator::waits_on(self.agent, self.unavailable) {
            after = format!(": {text}");
        }
        if self.asks() && self.last_known {
            let space = if after.is_empty() { "" } else { " " };
            after = format!("{after}{space}· {}", agent_indicator::LAST_KNOWN);
        }
        after
    }
}

/// The words a chip has room for.
#[derive(Default)]
pub(super) struct Fit {
    pub name: SharedString,
    pub after: SharedString,
    /// Something is left out, so the tooltip has to say it.
    pub is_cut: bool,
}

/// Fits `agents` in `room` beside each other, in the text style around them.
pub(super) fn fit(agents: &[Shown], named: bool, room: Pixels, window: &Window) -> Vec<Fit> {
    let base = window.text_style();
    let normal = gpui::TextStyle {
        font_size: px(TextStyle::Callout.painted()).into(),
        font_weight: TextStyle::Callout.weight(),
        ..base
    };
    let medium = gpui::TextStyle {
        font_weight: FontWeight::MEDIUM,
        ..normal.clone()
    };
    let ink = |asks: bool| if asks { &medium } else { &normal };
    let mut left = room - px(BETWEEN) * agents.len().saturating_sub(1) as f32;
    for shown in agents {
        let state = if shown.asks() {
            cut::width(NEEDS_INPUT, &medium, window)
        } else {
            let (words, spins) =
                agent_indicator::drawn_state(shown.agent, shown.unavailable, shown.last_known);
            let spinner = agent_indicator::SPINNER + agent_indicator::SPINNER_GAP;
            cut::width(&words, &normal, window) + px(if spins { spinner } else { 0. })
        };
        let gaps = PARTS * if named { 2. } else { 1. };
        left -= px(BORDERS + START + MARK + gaps + END) + state;
    }
    let whole: Vec<_> = agents
        .iter()
        .map(|shown| match named {
            true => cut::width(&shown.agent.name, &normal, window).min(px(CHIP_NAME_MAX)),
            false => px(0.),
        })
        .collect();
    let names: Vec<_> = agents
        .iter()
        .zip(share(&whole, left))
        .map(|(shown, room)| cut::cut(&shown.agent.name, &normal, room, window))
        .collect();
    for name in &names {
        left -= cut::width(name, &normal, window);
    }
    agents
        .iter()
        .zip(names)
        .map(|(shown, name)| {
            let whole = shown.after();
            let style = ink(shown.asks());
            // A colon stands against the words before it.
            let gap = px(if whole.starts_with(':') { 0. } else { PARTS });
            let after = match named && !whole.is_empty() {
                true => cut::cut(&whole, style, left - gap, window),
                false => SharedString::default(),
            };
            // A colon with nothing said after it is only a loose mark.
            let after = match after.as_ref() {
                ":…" | "·…" | "…" => SharedString::default(),
                _ => after,
            };
            if !after.is_empty() {
                left -= gap + cut::width(&after, style, window);
            }
            Fit {
                is_cut: *name != *shown.agent.name || *after != *whole,
                name,
                after,
            }
        })
        .collect()
}

/// Shares `room` out so that whoever wants less than an even part gets it all
/// and the rest is even.
fn share(wants: &[Pixels], room: Pixels) -> Vec<Pixels> {
    let mut order: Vec<_> = (0..wants.len()).collect();
    order.sort_by(|a, b| {
        wants[*a]
            .partial_cmp(&wants[*b])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut left = room.max(px(0.));
    let mut given = vec![px(0.); wants.len()];
    for (done, index) in order.into_iter().enumerate() {
        given[index] = wants[index].min((left / (wants.len() - done) as f32).floor());
        left -= given[index];
    }
    given
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn a_short_name_leaves_its_room_to_a_long_one() {
        let share = |wants: [f32; 2], room| share(&wants.map(px), px(room));
        assert_eq!(share([30., 120.], 200.), [px(30.), px(120.)]);
        assert_eq!(share([120., 30.], 100.), [px(70.), px(30.)]);
        assert_eq!(share([90., 120.], 101.), [px(50.), px(51.)]);
        assert_eq!(share([90., 120.], -5.), [px(0.), px(0.)]);
    }
}
