//! Presentation only. Published status is authority; the clock never reads terminals.
use super::{
    SnapshotView,
    browser::home_agents::{Row, Status},
    status,
};
use gpui::{prelude::*, *};
pub(super) const FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
fn animated(row: &Row, unavailable: bool) -> bool {
    matches!(row.status, Status::Working) && !row.attention && !unavailable
}
fn glyph(row: &Row, unavailable: bool, frame: usize) -> &'static str {
    if unavailable {
        return "·";
    }
    if matches!(row.status, Status::Disconnected) {
        return "·";
    }
    if matches!(row.status, Status::Failed) {
        return "×";
    }
    if row.attention {
        return "!";
    }
    match row.status {
        Status::Working => FRAMES[frame % FRAMES.len()],
        Status::Blocked => "!",
        Status::Done => "✓",
        Status::Failed => "×",
        Status::Disconnected => "·",
        Status::Idle => "○",
    }
}
/// The state's words, as the badge shows them and a screen reader says them.
pub(super) fn state_label(row: &Row, unavailable: bool) -> &'static str {
    label(row, unavailable)
}
fn label(row: &Row, unavailable: bool) -> &'static str {
    if unavailable {
        return "Unavailable";
    }
    if matches!(row.status, Status::Disconnected) {
        return "Unknown";
    }
    if matches!(row.status, Status::Failed) {
        return "Failed";
    }
    if row.attention || matches!(row.status, Status::Blocked) {
        return "Needs input";
    }
    match row.status {
        Status::Working => "Working",
        Status::Done => "Done",
        _ => "Idle",
    }
}
/// A Home chip's state words: a chat that is not waiting says why it
/// stopped ("Agent exited") where an agent says "Failed" (#896).
fn chip_words(row: &Row, unavailable: bool) -> String {
    let words = label(row, unavailable);
    match row
        .chat
        .as_ref()
        .and_then(|chat| chat.status_text.as_deref())
    {
        Some(text) if !unavailable && words != "Needs input" => text.to_owned(),
        _ => words.to_owned(),
    }
}
/// All a Home chip has to say after the agent's name, for a tooltip and a
/// screen reader: a waiting chat's permission and "last known" included.
pub(super) fn said_state(row: &Row, unavailable: bool, last_known: bool) -> String {
    let mut words = chip_words(row, unavailable);
    if let Some(text) = waits_on(row, unavailable) {
        words = format!("{words}: {text}");
    }
    if last_known {
        words = format!("{words} · {LAST_KNOWN}");
    }
    words
}
/// A Home chip's state as drawn, for an agent that isn't waiting: its words,
/// after a dot or (`true`) after the spinner.
pub(super) fn drawn_state(row: &Row, unavailable: bool, last_known: bool) -> (String, bool) {
    let words = chip_words(row, unavailable);
    match animated(row, unavailable) && !last_known {
        true => (words, true),
        false => (format!("· {words}"), false),
    }
}
/// The spinner as wide as its dots are drawn: a wider slot would show as a
/// gap before "Working".
pub(super) const SPINNER: f32 = 7.;
/// The room between a state's mark, dot or spinner, and its word.
pub(super) const MARK_GAP: f32 = crate::lattice::TIGHT;
/// The permission a waiting chat names (#896).
pub(super) fn waits_on(row: &Row, unavailable: bool) -> Option<&str> {
    let text = row.chat.as_ref()?.status_text.as_deref()?;
    (label(row, unavailable) == "Needs input").then_some(text)
}
/// The order agents take a session row's few chips in (#1028): the ones that
/// need you, then working, then done, then the rest.
pub(super) fn urgency(row: &Row, unavailable: bool) -> u8 {
    match label(row, unavailable) {
        "Needs input" => 0,
        "Working" => 1,
        "Done" => 2,
        _ => 3,
    }
}
/// The one colour "needs input" wears everywhere, in every theme: the agent's
/// badge and Home's pill (#705). Before inking.
pub(super) fn attention_ink(theme: &crate::config::Theme) -> u32 {
    status::Status::NeedsInput.color(theme)
}
/// Where a state mark is drawn, which decides the plates it is inked on.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Plate {
    /// The theme's own background, surface and active fill: Home's table.
    Chrome,
    /// A sidebar row on the frosted sidebar, bare or under its washes.
    Sidebar,
    /// A pane card's header, bare or under its washes.
    Header,
}
/// The "needs input" pill (#746 mockup): the attention colour as a wash (12%
/// in a light theme, 14% in a dark one), a 5 pt dot and words at Caption,
/// weight 600, 18 pt high, with no outline. The wash is laid opaque over the
/// plate's own colour, so the pill reads the same over the frost whatever
/// the desktop; the dot and words are the attention colour, moved only as
/// far as they must to read at 4.6:1 on it.
pub(super) fn attention_pill(
    theme: &crate::config::Theme,
    on: Plate,
    words: impl Into<SharedString>,
) -> Div {
    let (wash, ink) = attention_pill_colors(theme, on);
    pill(wash, ink, words)
}
/// "Needs input" on a sidebar row and in a pane's header (#1028): a dot and
/// the words in the attention colour, with no fill, moved only as far as they
/// must to read on every plate they are drawn on.
pub(super) fn attention_words(
    theme: &crate::config::Theme,
    on: Plate,
    words: impl Into<SharedString>,
) -> Div {
    let ink = words_ink(theme, on, attention_ink(theme));
    marked(ink, words).children(super::design::ink_probe(move || {
        format!("agent-state-{on:?}")
    }))
}
/// `color` as small words on `on`: 4.6:1 on every plate they are drawn on.
pub(super) fn words_ink(theme: &crate::config::Theme, on: Plate, color: u32) -> u32 {
    let ink = |plates: &[u32]| crate::contrast::tint(color, plates, super::ink::TARGET);
    match on {
        Plate::Chrome => ink(&super::design::solid_plates(theme)),
        Plate::Sidebar => super::design::row_text(theme, color),
        Plate::Header => ink(&super::pane_chrome::header_plates(theme)),
    }
}
/// What a last-known pill and chip add after their words (#362).
pub(super) const LAST_KNOWN: &str = "last known";
/// A last-known "needs input" mark's words.
pub(super) fn last_known_words() -> String {
    format!("Needs input · {LAST_KNOWN}")
}
fn pill(wash: Hsla, ink: u32, words: impl Into<SharedString>) -> Div {
    marked(ink, words)
        .debug_selector(|| "attention-pill".into())
        .px(px(crate::lattice::GAP))
        .rounded_full()
        .bg(wash)
}
/// A 5 pt dot and words, both in `ink`.
fn marked(ink: u32, words: impl Into<SharedString>) -> Div {
    div()
        .flex_none()
        .h(px(18.))
        .flex()
        .items_center()
        .gap(px(MARK_GAP))
        .text_color(rgb(ink))
        .text_size(px(bezel_theme::TextStyle::Caption.size()))
        .font_weight(FontWeight::SEMIBOLD)
        .whitespace_nowrap()
        .child(
            div()
                .debug_selector(|| "state-mark".into())
                .flex_none()
                .size(px(5.))
                .rounded_full()
                .bg(rgb(ink)),
        )
        .child(
            div()
                .debug_selector(|| "state-word".into())
                .child(words.into()),
        )
}
/// The pill's opaque wash and the ink of its dot and words.
pub(super) fn attention_pill_colors(theme: &crate::config::Theme, on: Plate) -> (Hsla, u32) {
    let accent = attention_ink(theme);
    let dark = crate::contrast::luminance(theme.background) < 0.5;
    // The plate is Bezel's: the sidebar's surface (the frost's own tone), or
    // the background a card or Home's table sits on.
    let bezel = super::design::palette(theme);
    let plate = match on {
        Plate::Sidebar => bezel.surface,
        Plate::Chrome | Plate::Header => bezel.bg,
    };
    let wash = bezel_theme::flatten(
        Hsla::from(rgb(accent)).opacity(if dark { 0.14 } else { 0.12 }),
        plate,
    );
    let packed = u32::from(Rgba::from(wash)) >> 8;
    (wash, crate::contrast::tint(accent, &[packed], 4.6))
}
/// The state's colour before inking: one of the four status colours, or the
/// muted ink for an agent that has none.
fn hue(row: &Row, unavailable: bool, theme: &crate::config::Theme) -> u32 {
    if unavailable || matches!(row.status, Status::Disconnected) {
        theme.muted
    } else if matches!(row.status, Status::Failed) {
        status::Status::Failed.color(theme)
    } else if row.attention || matches!(row.status, Status::Blocked) {
        status::Status::NeedsInput.color(theme)
    } else if matches!(row.status, Status::Done) {
        status::Status::Done.color(theme)
    } else if matches!(row.status, Status::Working) {
        status::Status::Working.color(theme)
    } else {
        theme.muted
    }
}
/// The state's colour for its mark and its words, on `on`'s plates.
pub(super) fn color(row: &Row, unavailable: bool, theme: &crate::config::Theme, on: Plate) -> u32 {
    words_ink(theme, on, hue(row, unavailable, theme))
}
impl SnapshotView {
    /// Agent marks show their last known state, not a current one: the agent
    /// lane is paused for a drop (#362), and the drop has lasted long enough
    /// for quiet reconnect to show its words and mute pane titles (#357's
    /// 8 s, on its clock). A shorter drop changes nothing on screen.
    ///
    /// Once shown, the mark stays until the flag clears: the link coming back
    /// ends the connection's words, but the rows are still the old ones
    /// until the re-read lands.
    pub(super) fn agents_shown_last_known(&self) -> bool {
        let marked = &self.connection.agents_marked;
        if !self.browser_state.agents_last_known {
            marked.set(false);
            return false;
        }
        if self.connection_mutes_titles() {
            marked.set(true);
        }
        marked.get()
    }
    /// One agent's state may be old: this Mac's lane is marked last known,
    /// or the machine that lists its session is away (#360's r4).
    ///
    /// The agent's session is found, in order:
    /// - within the agent's machine: the machine its row was observed on
    ///   (every row the daemon projects carries it), or the workspace fleet
    ///   publication's scope for it;
    /// - for the open workspace's own agents, as the open session's fleet
    ///   entry (the one the sidebar leads with), since live ids (`$0`, …)
    ///   repeat across machines;
    /// - otherwise (only a row without a machine, which the projection never
    ///   publishes) by the live id alone, which errs toward "last known".
    pub(super) fn agent_last_known(&self, row: &Row) -> bool {
        if self.agents_shown_last_known() {
            return true;
        }
        let machine = row.machine.as_deref().or_else(|| {
            let state = &self.browser_state;
            (state.workspace_fleet_agents.as_ref())
                .or_else(|| state.drawn_fleet_agents())
                .and_then(|p| p.sessions.get(&row.key))
                .map(|scope| scope.machine.as_str())
        });
        if machine.is_none()
            && self.in_open_workspace(row)
            && let Some(open) = self.workspace_open_session(&row.session_id)
        {
            return self.session_away(open).is_some();
        }
        self.browser_state.fleet.as_ref().is_some_and(|fleet| {
            fleet
                .groups
                .iter()
                .filter(|group| machine.is_none_or(|machine| group.id == machine))
                .flat_map(|group| group.sessions.iter())
                .filter(|session| session.session_id.as_deref() == Some(&row.session_id))
                .any(|session| self.session_away(session).is_some())
        })
    }
    /// `row` is one of the open workspace's own agents (its `workspace_agents`
    /// roster), not another roster's row that shares the live id (F7, Home).
    fn in_open_workspace(&self, row: &Row) -> bool {
        self.browser_state
            .drawn_workspace_agents()
            .is_some_and(|w| {
                w.session_id == row.session_id && w.roster.rows.iter().any(|r| r.key == row.key)
            })
    }
    /// The fleet entry of the session open in the workspace, when `session`
    /// is its live id: as the sidebar's lead (`hierarchy::open`).
    fn workspace_open_session(&self, session: &str) -> Option<&super::browser::fleet::Session> {
        let state = &self.browser_state;
        if state.surface != super::browser::Surface::Workspace
            || state.selected_session.as_deref() != Some(session)
        {
            return None;
        }
        state
            .fleet
            .as_ref()?
            .groups
            .iter()
            .filter(|g| !g.conflict && g.state == super::browser::fleet::Phase::Ready)
            .flat_map(|g| g.sessions.iter())
            .find(|s| s.active && s.session_id.as_deref() == Some(session))
    }
    pub(in crate::tmux_snapshot) fn agent_motion(&self) -> bool {
        self.presence.active()
            && self.picker.is_none()
            && self.new_session.is_none()
            && self.pane_actions.is_none()
    }
    /// Starts or stops the spinner overlay's tick; never repaints this view.
    pub(super) fn tick_agent_indicators(&mut self, cx: &mut Context<Self>) {
        self.agent_animation.sync(self.agent_motion(), cx);
    }
    /// A Home chip's state after the agent's name (#746): the spinner and
    /// "Working", or "· Done", "· Idle" and the like, in the state's colour
    /// (#1076); one that may be old, or that has no colour, is muted.
    pub(super) fn agent_chip_state(
        &self,
        row: &Row,
        unavailable: bool,
        last_known: bool,
        probe: String,
    ) -> AnyElement {
        let theme = self.theme();
        let (words, spinning) = drawn_state(row, unavailable, last_known);
        let ink = rgb(color(row, unavailable || last_known, &theme, Plate::Chrome));
        let state = div()
            .debug_selector(|| "agent-badge".into())
            .flex_none()
            .flex()
            .items_center()
            .text_color(ink)
            .children(super::design::ink_probe(|| "agent-chip-state".into()))
            .children(super::design::text_probe(
                move || probe.clone(),
                words.clone(),
            ));
        if spinning {
            state
                .child(self.agent_glyph(row, unavailable, last_known))
                // Not a flex gap: the tests' probes would each add one.
                .child(
                    div()
                        .debug_selector(|| "state-word".into())
                        .ml(px(MARK_GAP))
                        .child(words),
                )
                .into_any_element()
        } else {
            state.child(words).into_any_element()
        }
    }
    /// A sidebar pane row's and a pane header's state (#746): a dot and its
    /// word, or the spinner and "Working" (#1076). Nothing for an idle agent,
    /// and a bare "·" for one whose state isn't known.
    /// `last_known`: this agent's state may be old (`agents_shown_last_known`,
    /// or its machine is away).
    pub(super) fn agent_state(
        &self,
        row: &Row,
        unavailable: bool,
        on: Plate,
        last_known: bool,
    ) -> Option<AnyElement> {
        if label(row, unavailable) == "Needs input" {
            let words = if last_known {
                last_known_words()
            } else {
                "Needs input".into()
            };
            return Some(
                attention_words(&self.theme(), on, words.clone())
                    .debug_selector(|| "agent-badge".into())
                    .children(super::design::text_probe(
                        move || format!("agent-state-{on:?}"),
                        words,
                    ))
                    .into_any_element(),
            );
        }
        if !unavailable && matches!(row.status, Status::Idle) {
            return None;
        }
        let theme = self.theme();
        let ink = color(row, unavailable || last_known, &theme, on);
        let known = !unavailable && !matches!(row.status, Status::Disconnected);
        let word = known.then(|| label(row, unavailable));
        let probes = move |word: &'static str| {
            super::design::text_probe(move || format!("agent-word-{on:?}"), word)
        };
        if let Some(word) = word.filter(|_| !animated(row, unavailable)) {
            return Some(
                marked(ink, word)
                    .debug_selector(|| "agent-glyph".into())
                    .children(super::design::ink_probe(move || {
                        format!("agent-glyph-{on:?}")
                    }))
                    .children(probes(word))
                    .into_any_element(),
            );
        }
        Some(
            div()
                .debug_selector(|| "agent-glyph".into())
                .flex_none()
                .flex()
                .items_center()
                .text_color(rgb(ink))
                // Keyed by where it's drawn, so a test reads each call site's ink.
                .children(super::design::ink_probe(move || {
                    format!("agent-glyph-{on:?}")
                }))
                .child(self.agent_glyph(row, unavailable, last_known))
                .children(word.map(|word| {
                    div()
                        .debug_selector(|| "state-word".into())
                        .ml(px(MARK_GAP))
                        .text_size(px(bezel_theme::TextStyle::Caption.size()))
                        .font_weight(FontWeight::SEMIBOLD)
                        .whitespace_nowrap()
                        .child(word)
                        .children(probes(word))
                }))
                .into_any_element(),
        )
    }
    /// `still`: the state is last known, so a running agent's mark doesn't turn.
    fn agent_glyph(&self, row: &Row, unavailable: bool, still: bool) -> Div {
        let slots = self.agent_animation.clone();
        // A running row only reserves its slot: the overlay paints the frames.
        let running =
            animated(row, unavailable) && slots.attached() && self.agent_motion() && !still;
        div()
            .debug_selector(|| "state-mark".into())
            .relative()
            .w(px(SPINNER))
            .flex_shrink_0()
            .whitespace_nowrap()
            .child(
                div()
                    .when(running, |glyph| glyph.text_color(transparent_black()))
                    .child(glyph(row, unavailable, slots.frame())),
            )
            .when(running, |slot| {
                slot.child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, _| slots.reserve(bounds, window),
                    )
                    // Pinned to the slot: without an inset, an absolute
                    // child sits at its static position, one line below.
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
                )
            })
    }
}
#[cfg(test)]
#[path = "chat_rows_tests.rs"]
mod chat_rows_tests;
#[cfg(test)]
#[path = "agents_last_known_sites_tests.rs"]
mod last_known_sites_tests;
#[cfg(test)]
#[path = "agents_last_known_tests.rs"]
mod last_known_tests;
#[cfg(test)]
#[path = "agent_indicator_tests.rs"]
mod tests;
