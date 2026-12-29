//! The muted words after a row's name that say which agent it is ("Claude",
//! "Claude chat"), where its name doesn't (#1028). The name comes first: the
//! words shorten, then go, before any of it is cut. The tooltip and VoiceOver
//! always have them.
use super::*;
use crate::tmux_snapshot::{
    cut,
    faded::{Cover, faded},
};
use crate::typography::{self, Typeset as _};

/// The name keeps room for this many of its characters beside words that stay.
const NAME_KEEPS: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(in crate::tmux_snapshot) struct KindWords {
    pub full: String,
    /// What is left of `full` when there is no room for it.
    pub short: Option<&'static str>,
}

/// The words for an agent called `name`; `None` when the name says it all.
pub(in crate::tmux_snapshot) fn kind_words(
    name: &str,
    harness: Option<&str>,
    chat: bool,
) -> Option<KindWords> {
    let agent = agent_word(harness);
    let name = name.trim().to_lowercase();
    // "Chat · Claude Code": a chat's name before the daemon lists it.
    let (says_chat, name) = match name.strip_prefix("chat · ") {
        Some(rest) => (true, rest),
        None => (false, name.as_str()),
    };
    let word = agent.to_lowercase();
    let says_agent = name == word || name == format!("{word} code") || Some(name) == harness;
    match (chat && !says_chat, says_agent) {
        (true, true) => Some(KindWords {
            full: "chat".into(),
            short: None,
        }),
        (true, false) => Some(KindWords {
            full: format!("{agent} chat"),
            short: Some("chat"),
        }),
        (false, true) => None,
        (false, false) => Some(KindWords {
            full: agent.into(),
            short: None,
        }),
    }
}

fn agent_word(harness: Option<&str>) -> &'static str {
    match harness {
        Some("claude-code" | "claude") => "Claude",
        Some("codex") => "Codex",
        Some("opencode") => "OpenCode",
        Some("gemini") => "Gemini",
        Some("cursor") => "Cursor",
        Some("copilot") => "Copilot",
        _ => "Agent",
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shown {
    Full,
    Short,
    Nothing,
}

/// What fits in `room` beside the whole name.
fn fit(room: Pixels, name: Pixels, full: Pixels, short: Option<Pixels>) -> Shown {
    if name + full <= room {
        Shown::Full
    } else if short.is_some_and(|short| name + short <= room) {
        Shown::Short
    } else {
        Shown::Nothing
    }
}

fn drawn(words: &str) -> String {
    format!(" · {words}")
}

/// What a row's line says: its name, then any words after a "·".
pub(super) struct Line {
    pub index: usize,
    pub name: String,
    pub words: Option<KindWords>,
    /// The words' own ink, when it isn't the name's.
    pub ink: Option<Rgba>,
    /// The words stay however narrow the row: that a project is away.
    pub keep: bool,
    /// Whether what is cut, or goes under `cover`, shows in this line's own
    /// tooltip.
    pub tip: bool,
    /// What shows over the row's end at times.
    pub cover: Option<Cover>,
}

impl Line {
    /// The name and its words on one line. The words are chosen when the
    /// line's width is known: what stands to its right (the agent's state)
    /// is laid out first and is never cut.
    pub(super) fn render(self) -> Canvas<AnyElement> {
        canvas(
            move |bounds, window, cx| {
                let mut line = self.choose(bounds, window);
                line.prepaint_as_root(bounds.origin, bounds.size.into(), window, cx);
                line
            },
            |_, mut line, window, cx| line.paint(window, cx),
        )
    }

    fn choose(self, bounds: Bounds<Pixels>, window: &Window) -> AnyElement {
        let room = bounds.size;
        let Self {
            index, name, words, ..
        } = self;
        let style = window.text_style();
        let quiet = TextStyle {
            font_weight: typography::REGULAR,
            ..style.clone()
        };
        let after = |words: &str| cut::width(&drawn(words), &quiet, window);
        let whole = cut::width(&name, &style, window);
        let least: String = name.chars().take(NAME_KEEPS).collect();
        let least = cut::width(&least, &style, window);
        let full = words.as_ref().map(|words| words.full.as_str());
        let shown = words.as_ref().and_then(|words| {
            let short = words.short.map(after);
            match fit(room.width, whole, after(&words.full), short) {
                _ if self.keep => full,
                Shown::Full => full,
                Shown::Short => words.short,
                Shown::Nothing => None,
            }
        });
        let beside = shown.map_or(px(0.), after);
        let left = (room.width - beside).max(least.min(room.width));
        let end = bounds.left() + whole.min(left) + beside;
        let covered = (self.cover.as_ref().and_then(Cover::start)).is_some_and(|start| end > start);
        let is_cut = whole > left || shown != full || covered;
        let told = format!("{name}{}", full.map(drawn).unwrap_or_default());
        div()
            .id(("sidebar-kind-words", index))
            .w(room.width)
            .h(room.height)
            .flex()
            .items_center()
            .overflow_hidden()
            .whitespace_nowrap()
            .child(faded(
                name.clone().into(),
                self.cover.clone(),
                div()
                    .debug_selector(move || format!("tmux-sidebar-title-{index}"))
                    .flex_none()
                    .w(whole.min(left))
                    .overflow_hidden()
                    .child(crate::sidebar::label_text(&name))
                    .children(crate::tmux_snapshot::design::ink_probe(move || {
                        format!("sidebar-label-{index}")
                    })),
            ))
            .children(shown.map(|shown| {
                div()
                    .debug_selector(move || format!("tmux-sidebar-words-{index}"))
                    .flex_none()
                    .weight(typography::REGULAR)
                    .when_some(self.ink, |words, ink| words.text_color(ink))
                    .child(faded(
                        drawn(shown).into(),
                        self.cover.clone(),
                        div().child(drawn(shown)),
                    ))
                    .children(crate::tmux_snapshot::design::text_probe(
                        move || format!("sidebar-words-{index}"),
                        shown,
                    ))
            }))
            .when(is_cut && self.tip, |line| {
                line.tooltip(move |_, cx| {
                    crate::tmux_snapshot::glass_ink::wrapped_tooltip(told.clone().into(), cx)
                })
            })
            .into_any_element()
    }
}

#[cfg(test)]
#[path = "kind_words_tests.rs"]
mod tests;
