//! The picker's list and its chat step, as the approved mockup draws them
//! ("new-pane", states 1 to 3): Terminal first and selected, number keys
//! pick, typing filters, and text that matches nothing runs in a terminal.
use super::super::{SnapshotView, browser, design};
use crate::config::Theme;
use crate::typography::{self, Typeset as _};
use gpui::{prelude::*, *};

/// What the picker chose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Choice {
    Terminal,
    Run(String),
    AgentInTerminal,
    StartChat,
}

/// The list, or the chat's "Which agent?" step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Step {
    List,
    Agent,
}

/// One row of the list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Row {
    Run(String),
    Terminal,
    Chat,
    AgentInTerminal,
}

impl Row {
    fn name(&self) -> String {
        match self {
            Self::Run(text) => format!("Run {text} in a terminal"),
            Self::Terminal => "Terminal".into(),
            Self::Chat => "Chat with an agent".into(),
            Self::AgentInTerminal => "Agent in a terminal".into(),
        }
    }
    fn detail(&self, chat: bool) -> &'static str {
        match self {
            Self::Run(_) => "Types it into this pane's shell",
            Self::Terminal => "The shell this split opened",
            Self::Chat if chat => "Native chat with Claude Code",
            Self::Chat => "This machine's daemon does not run agent chats",
            Self::AgentInTerminal => "Runs claude in this pane's shell",
        }
    }
}

/// What a marked pane's picker starts from (review of #517): the text and
/// the step the keys typed before it showed left it at, and where the pane
/// went ("Right of cargo test").
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(in crate::tmux_snapshot) struct Seed {
    pub(in crate::tmux_snapshot) text: String,
    pub(in crate::tmux_snapshot) agent: bool,
    pub(in crate::tmux_snapshot) place: String,
}

/// What Return does on `query`, with the first row selected: a choice, or
/// the chat's agent step (`None`).
pub(in crate::tmux_snapshot) fn on_return(query: &str) -> Option<Choice> {
    match rows(query).into_iter().next()? {
        Row::Run(text) => Some(Choice::Run(text)),
        Row::Terminal => Some(Choice::Terminal),
        Row::AgentInTerminal => Some(Choice::AgentInTerminal),
        Row::Chat => None,
    }
}

/// The most characters the picker's text holds. Text that would pass it is
/// refused whole, so "Run <text>" never runs a command cut short.
pub(in crate::tmux_snapshot) const MAX_TEXT: usize = 4096;

/// Text from a paste, the input method or an early key, as the picker takes
/// it: `None` with a line break in it, which must not run or join lines
/// before the user's Return. A tab reads as a space; other control
/// characters are dropped.
pub(in crate::tmux_snapshot) fn accepted_text(text: &str) -> Option<String> {
    if text.contains(['\n', '\r']) {
        return None;
    }
    Some(
        text.chars()
            .filter_map(|c| match c {
                '\t' => Some(' '),
                c if c.is_control() => None,
                c => Some(c),
            })
            .collect(),
    )
}

/// `text` joined to `query`, or `None` when it is refused or would pass
/// [`MAX_TEXT`].
pub(in crate::tmux_snapshot) fn joined(query: &str, text: &str) -> Option<String> {
    let text = accepted_text(text)?;
    (query.chars().count() + text.chars().count() <= MAX_TEXT).then(|| format!("{query}{text}"))
}

/// The words a typed word can start (#922 PM): a row's name without its
/// filler words, so "w" or "in" is a command to run, not "with" or "in".
fn name_words(name: &str) -> Vec<&str> {
    name.split_whitespace()
        .filter(|word| !matches!(*word, "a" | "an" | "in" | "with"))
        .collect()
}

/// The rows for `query`: in order, every row where each typed word starts a
/// word of its name, or, when it matches none, a row that runs it, then
/// Terminal.
pub(in crate::tmux_snapshot) fn rows(query: &str) -> Vec<Row> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let all = [Row::Terminal, Row::Chat, Row::AgentInTerminal];
    let found: Vec<Row> = all
        .into_iter()
        .filter(|row| {
            let name = row.name().to_lowercase();
            let keys = name_words(&name);
            words
                .iter()
                .all(|w| keys.iter().any(|key| key.starts_with(w.as_str())))
        })
        .collect();
    let text = query.trim();
    if found.is_empty() && !text.is_empty() {
        return vec![Row::Run(text.to_owned()), Row::Terminal];
    }
    found
}

/// The picker over one pane: its text, its cursor and its step.
pub(in crate::tmux_snapshot) struct Picker {
    pane: String,
    host: WeakEntity<SnapshotView>,
    pub(in crate::tmux_snapshot) query: String,
    pub(in crate::tmux_snapshot) cursor: usize,
    pub(in crate::tmux_snapshot) step: Step,
    seeded: bool,
    place: String,
    theme: Option<Theme>,
    chat: bool,
    machine: String,
    folder: String,
}

impl Picker {
    pub(in crate::tmux_snapshot) fn new(pane: String, host: WeakEntity<SnapshotView>) -> Self {
        Self {
            pane,
            host,
            query: String::new(),
            cursor: 0,
            step: Step::List,
            seeded: false,
            place: String::new(),
            theme: None,
            chat: false,
            machine: String::new(),
            folder: String::new(),
        }
    }

    /// Takes the publication: the text typed before the picker appeared
    /// (once), whether chats run here, the machine and the session.
    pub(in crate::tmux_snapshot) fn sync(&mut self, state: &browser::State, theme: &Theme) -> bool {
        let mut changed = false;
        if !self.seeded {
            self.seeded = true;
            let seed = state.new_panes.get(&self.pane).cloned().unwrap_or_default();
            self.query = seed.text;
            self.place = seed.place;
            if seed.agent {
                self.step = Step::Agent;
            }
            changed = true;
        }
        let chat = crate::tmux_snapshot::chat::new_chat::offered(state);
        let machine = match state.remote_copy.machine.trim() {
            "" => "This Mac".to_owned(),
            name => name.to_owned(),
        };
        let folder = state
            .selected_session
            .as_ref()
            .and_then(|id| state.sessions.iter().find(|s| &s.id == id))
            .map(|s| format!("The project of {}", s.label))
            .unwrap_or_else(|| "The session's project".into());
        if self.theme.as_ref() != Some(theme)
            || chat != self.chat
            || machine != self.machine
            || folder != self.folder
        {
            self.theme = Some(theme.clone());
            self.chat = chat;
            self.machine = machine;
            self.folder = folder;
            changed = true;
        }
        changed
    }

    pub(in crate::tmux_snapshot) fn rows(&self) -> Vec<Row> {
        rows(&self.query)
    }

    /// Text from a paste or the input method joins the list's text, without
    /// control characters.
    pub(super) fn type_text(&mut self, text: &str) -> bool {
        if self.step != Step::List {
            return false;
        }
        let Some(query) = joined(&self.query, text) else {
            return false;
        };
        self.query = query;
        self.cursor = 0;
        true
    }

    /// The pane's title: "New chat" once the chat is chosen.
    pub(super) fn title(&self) -> &'static str {
        match self.step {
            Step::List => "New pane",
            Step::Agent => "New chat",
        }
    }

    /// Where the pane went, on which machine: "Right of cargo test · This Mac".
    #[cfg(test)]
    pub(super) fn where_line(&self) -> String {
        if self.place.is_empty() {
            self.machine.clone()
        } else {
            format!("{} · {}", self.place, self.machine)
        }
    }

    /// One key while the pane is selected. Every key is the picker's.
    pub(super) fn key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let stroke = &event.keystroke;
        if stroke.modifiers.platform && !stroke.modifiers.control && stroke.key == "v" {
            let pasted = cx.read_from_clipboard().and_then(|item| item.text());
            if let Some(text) = pasted
                && self.type_text(&text)
            {
                cx.notify();
            }
            return true;
        }
        if stroke.modifiers.platform || stroke.modifiers.control {
            return false;
        }
        let choice = match self.step {
            Step::Agent => match stroke.key.as_str() {
                "enter" => Some(Choice::StartChat),
                "escape" => {
                    self.step = Step::List;
                    None
                }
                _ => None,
            },
            Step::List => self.list_key(stroke),
        };
        if let Some(choice) = choice {
            self.choose(choice, window, cx);
        }
        cx.notify();
        true
    }

    fn list_key(&mut self, stroke: &Keystroke) -> Option<Choice> {
        let rows = self.rows();
        match stroke.key.as_str() {
            "escape" => return Some(Choice::Terminal),
            "enter" => return rows.get(self.cursor).and_then(|row| self.pick(row)),
            "up" => self.cursor = self.cursor.saturating_sub(1),
            "down" => self.cursor = (self.cursor + 1).min(rows.len().saturating_sub(1)),
            "backspace" => {
                self.query.pop();
                self.cursor = 0;
            }
            _ => {
                let text = stroke.key_char.as_deref().filter(|t| !t.is_empty())?;
                if self.query.is_empty()
                    && let Some(row) = text
                        .parse::<usize>()
                        .ok()
                        .filter(|n| *n >= 1)
                        .and_then(|n| rows.get(n - 1))
                {
                    return self.pick(row);
                }
                if !text.chars().any(char::is_control)
                    && let Some(query) = joined(&self.query, text)
                {
                    self.query = query;
                    self.cursor = 0;
                }
            }
        }
        None
    }

    /// What choosing `row` does: the chat asks which agent first.
    fn pick(&mut self, row: &Row) -> Option<Choice> {
        match row {
            Row::Run(text) => Some(Choice::Run(text.clone())),
            Row::Terminal => Some(Choice::Terminal),
            Row::AgentInTerminal => Some(Choice::AgentInTerminal),
            Row::Chat => {
                self.step = Step::Agent;
                None
            }
        }
    }

    /// Hands the choice to the window, after this key or click is done.
    fn choose(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        let (host, pane) = (self.host.clone(), self.pane.clone());
        window.defer(cx, move |window, cx| {
            let _ = host.update(cx, |view, cx| {
                view.choose_new_pane(&pane, choice, window, cx)
            });
        });
    }

    fn click(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let rows = self.rows();
        if let Some(row) = rows.get(row)
            && let Some(choice) = self.pick(row)
        {
            self.choose(choice, window, cx);
        }
        cx.notify();
    }
}

/// The room the box keeps from the pane's edges (#929: at least 12 px).
pub(in crate::tmux_snapshot) const EDGE: f32 = crate::lattice::INSET;
/// The box's width when the pane has room for it.
const BOX: f32 = 460.;

/// One line of text that shortens with an ellipsis when it runs out of room.
fn line(selector: &'static str, text: impl Into<SharedString>) -> Div {
    div()
        .debug_selector(move || selector.into())
        .min_w_0()
        .truncate()
        .child(text.into())
}

/// `div` with flex shrink `factor`: the where line's machine part gives way
/// long before the pane it names (#929).
fn shrinking(mut element: Div, factor: f32) -> Div {
    element.style().flex_shrink = Some(factor);
    element
}

impl Render for Picker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(theme) = self.theme.as_ref() else {
            return div().into_any_element();
        };
        let palette = design::palette(theme);
        let card = div()
            .id("new-pane-picker")
            .debug_selector(|| "new-pane-picker".into())
            .w_full()
            .max_w(px(BOX))
            .overflow_hidden()
            .flex()
            .flex_col()
            .gap(px(crate::lattice::GAP))
            .p(px(crate::lattice::INSET))
            .rounded(px(crate::lattice::size::CARD_RADIUS))
            .bg(palette.surface_card)
            .border_1()
            .border_color(palette.border)
            .typeset(typography::LABEL)
            .text_color(palette.text);
        let card = match self.step {
            Step::List => self.list(card, &palette, cx),
            Step::Agent => self.agent(card, &palette, cx),
        };
        div()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .px(px(EDGE))
            .py(px(EDGE))
            .overflow_hidden()
            .bg(palette.bg)
            .child(card)
            .into_any_element()
    }
}

impl Picker {
    fn list(
        &self,
        card: Stateful<Div>,
        p: &bezel_theme::Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let query = if self.query.is_empty() {
            line("new-pane-query", "Choose a pane, or type a command").text_color(p.text_muted)
        } else {
            line("new-pane-query", self.query.clone())
        };
        let typed = !self.query.is_empty();
        let rows = self.rows();
        // The where line: "Right of <pane>", then the machine, which gives
        // way first.
        let place = (!self.place.is_empty())
            .then(|| shrinking(line("new-pane-place", self.place.clone()), 1.));
        let machine = shrinking(
            line(
                "new-pane-machine",
                if self.place.is_empty() {
                    self.machine.clone()
                } else {
                    format!(" · {}", self.machine)
                },
            ),
            1000.,
        );
        card.child(
            div()
                .flex()
                .gap(px(crate::lattice::GAP))
                .min_w_0()
                .pb(px(crate::lattice::GAP))
                .border_b_1()
                .border_color(p.border_faint)
                // The prompt or the typed text keeps its width; the where
                // line, secondary, gives way first (#929).
                .child(query.flex_grow(1.))
                .child(
                    shrinking(div(), 1000.)
                        .debug_selector(|| "new-pane-where".into())
                        .flex()
                        .min_w_0()
                        .text_color(p.text_faint)
                        .children(place)
                        .child(machine),
                ),
        )
        .children(rows.iter().enumerate().map(|(index, row)| {
            let on = index == self.cursor;
            let dim = matches!(row, Row::Chat) && !self.chat;
            let key = if on {
                "↩".to_owned()
            } else if typed {
                String::new()
            } else {
                (index + 1).to_string()
            };
            div()
                .id(("new-pane-row", index))
                .debug_selector(move || format!("new-pane-row:{index}"))
                .flex()
                .items_center()
                .gap(px(crate::lattice::INSET))
                .min_w_0()
                .px(px(crate::lattice::GAP))
                .py(px(crate::lattice::TIGHT))
                .rounded(px(crate::lattice::size::ROW_RADIUS))
                .cursor_pointer()
                .when(on, |r| r.bg(p.element_active))
                .when(dim, |r| r.text_color(p.text_faint))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .debug_selector(move || format!("new-pane-row-name:{index}"))
                                .min_w_0()
                                .truncate()
                                .child(row.name()),
                        )
                        .child(
                            line("new-pane-row-detail", row.detail(self.chat))
                                .typeset(typography::SMALL)
                                .text_color(p.text_muted),
                        ),
                )
                .child(div().flex_none().text_color(p.text_faint).child(key))
                .on_click(cx.listener(move |picker, _, window, cx| picker.click(index, window, cx)))
        }))
        .child(
            line(
                "new-pane-footer",
                "↑↓ move · 1–3 pick · ↩ open · Esc terminal",
            )
            .pt(px(crate::lattice::TIGHT))
            .typeset(typography::SMALL)
            .text_color(p.text_faint),
        )
    }

    fn agent(
        &self,
        card: Stateful<Div>,
        p: &bezel_theme::Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let field = |label: &'static str, value: String| {
            div()
                .flex()
                .gap(px(crate::lattice::INSET))
                .min_w_0()
                .child(
                    div()
                        .flex_none()
                        .w(px(90.))
                        .text_color(p.text_muted)
                        .child(label),
                )
                .child(line("new-pane-field", value).flex_1())
        };
        let agent = |name: &'static str, note: &'static str| {
            div()
                .min_w_0()
                .p(px(crate::lattice::GAP))
                .rounded(px(crate::lattice::size::ROW_RADIUS))
                .border_1()
                .child(line("new-pane-agent-name", name))
                .child(line("new-pane-agent-note", note).typeset(typography::SMALL))
        };
        card.child(line("new-pane-back-title", "‹ Chat with an agent").text_color(p.text_muted))
            .child(line("new-pane-agent-title", "Which agent?").typeset(typography::HEADING))
            .child(
                agent(
                    "Claude Code",
                    if self.chat {
                        "Starts on this pane's machine"
                    } else {
                        "This machine's daemon does not run agent chats"
                    },
                )
                .debug_selector(|| "new-pane-agent:claude-code".into())
                .border_color(p.accent),
            )
            .child(
                agent("Codex", "Not available for chat yet")
                    .border_color(p.border_faint)
                    .text_color(p.text_faint),
            )
            .child(field("Machine", self.machine.clone()))
            .child(field("Folder", self.folder.clone()))
            .child(field(
                "Permissions",
                "Ask before running commands and editing files".into(),
            ))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_end()
                    .gap(px(crate::lattice::GAP))
                    .child(
                        div()
                            .id("new-pane-back")
                            .debug_selector(|| "new-pane-back".into())
                            .h(px(crate::lattice::size::BUTTON))
                            .px(px(crate::lattice::INSET))
                            .flex()
                            .items_center()
                            .cursor_pointer()
                            .gap(px(crate::lattice::GAP))
                            .child("Back")
                            .child(design::key(p, "Esc"))
                            .on_click(cx.listener(|picker, _, _, cx| {
                                picker.step = Step::List;
                                cx.notify();
                            })),
                    )
                    .child(
                        div()
                            .id("new-pane-start-chat")
                            .debug_selector(|| "new-pane-start-chat".into())
                            .h(px(crate::lattice::size::BUTTON))
                            .px(px(crate::lattice::INSET))
                            .flex()
                            .items_center()
                            .rounded(px(crate::lattice::size::PILL))
                            .bg(p.accent)
                            .text_color(p.on_accent)
                            .cursor_pointer()
                            .child("Start chat  ↩")
                            .on_click(cx.listener(|picker, _, window, cx| {
                                picker.choose(Choice::StartChat, window, cx)
                            })),
                    ),
            )
    }
}
