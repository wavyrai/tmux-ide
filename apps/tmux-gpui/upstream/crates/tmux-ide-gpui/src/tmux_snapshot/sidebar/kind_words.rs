//! The muted words after a row's name that say which agent it is ("Claude",
//! "Claude chat"), where its name doesn't (#1028). They give way to the name
//! when the sidebar is narrow; the tooltip and VoiceOver always have them.
use super::*;

/// The name keeps room for this many of its characters before any word shows.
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

/// What fits in `room` once the name has `name`, its whole width or its first
/// [`NAME_KEEPS`] characters, whichever is less.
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

/// `name` and its words on one line. The words are chosen when the line's
/// width is known: what stands to its right (the agent's state) is laid out
/// first and is never cut.
pub(super) fn line(index: usize, name: &str, words: &KindWords, muted: Rgba) -> Canvas<AnyElement> {
    let name = name.to_owned();
    let words = words.clone();
    canvas(
        move |bounds, window, cx| {
            let mut line = choose(index, &name, &words, muted, bounds.size, window);
            line.prepaint_as_root(bounds.origin, bounds.size.into(), window, cx);
            line
        },
        |_, mut line, window, cx| line.paint(window, cx),
    )
}

fn choose(
    index: usize,
    name: &str,
    words: &KindWords,
    muted: Rgba,
    room: Size<Pixels>,
    window: &Window,
) -> AnyElement {
    let style = window.text_style();
    let size = style.font_size.to_pixels(window.rem_size());
    let width = |text: String| {
        let run = style.to_run(text.len());
        window
            .text_system()
            .shape_line(text.into(), size, &[run], None)
            .width
            .ceil()
    };
    let least: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_KEEPS)
        .collect();
    let shown = match fit(
        room.width,
        width(least),
        width(drawn(&words.full)),
        words.short.map(|short| width(drawn(short))),
    ) {
        Shown::Full => Some(words.full.as_str()),
        Shown::Short => words.short,
        Shown::Nothing => None,
    };
    let told = format!("{name}{}", drawn(&words.full));
    div()
        .id(("sidebar-kind-words", index))
        .w(room.width)
        .h(room.height)
        .flex()
        .items_center()
        .child(
            div()
                .min_w_0()
                .truncate()
                .child(crate::sidebar::label_text(name))
                .children(crate::tmux_snapshot::design::ink_probe(move || {
                    format!("sidebar-label-{index}")
                })),
        )
        .children(shown.map(|shown| {
            div()
                .debug_selector(move || format!("tmux-sidebar-words-{index}"))
                .flex_none()
                .whitespace_nowrap()
                .font_weight(FontWeight::NORMAL)
                .text_color(muted)
                .child(drawn(shown))
                .children(crate::tmux_snapshot::design::text_probe(
                    move || format!("sidebar-words-{index}"),
                    shown,
                ))
        }))
        .when(shown != Some(words.full.as_str()), |line| {
            line.tooltip(move |_, cx| {
                crate::tmux_snapshot::glass_ink::wrapped_tooltip(told.clone().into(), cx)
            })
        })
        .into_any_element()
}

#[cfg(test)]
#[path = "kind_words_tests.rs"]
mod tests;
