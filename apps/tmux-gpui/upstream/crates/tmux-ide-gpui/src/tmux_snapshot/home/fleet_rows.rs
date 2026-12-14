//! A row of Home's session table (#705, Option A) and the table's column
//! labels: the favicon, the name, the session's agent, windows and panes,
//! and when it was last active.
use super::fleet::{
    ACTIVE_WIDTH, AGENT_CHIPS, AGENTS_WIDTH, CHIP_NAME_MAX, FAVICON, HINT_WIDTH, LAYOUT_WIDTH,
    NAME_MIN, ROW_GAP, ROW_HEIGHT, glyph, panes,
};
use super::*;

impl SnapshotView {
    /// One 34px session row with no rule (#705, Option A): the star (shown
    /// on a favourite, or under the pointer), the project's favicon or the
    /// terminal glyph, the name with "attached" and its agent, then windows
    /// and panes, when it was last active, and the keyboard row's ↵ hint.
    pub(super) fn fleet_session_row(
        &self,
        index: usize,
        row: usize,
        session: &browser::fleet::Session,
        cursor: bool,
        now: i64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let bezel = self.home_palette();
        let hover = bezel.element_hover;
        let request = self.browser_request;
        let token = session.selection.clone();
        let enabled = token.is_some()
            && self.browser_commands.is_some()
            && self.presence.ready()
            && self.browser_state.request == request;
        let group: SharedString = format!("fleet-row-{index}-{row}").into();
        // The star's tooltip box is its row cell: shown on a favourite, or
        // under the pointer.
        let star = self
            .fleet_preference_tip(
                ("fleet-favorite", index * 128 + row),
                session.favorite_action.as_deref(),
                !session.favorite,
                if session.favorite {
                    "Remove favorite"
                } else {
                    "Add favorite"
                },
                if session.favorite {
                    "icons/fleet-star-filled.svg"
                } else {
                    "icons/fleet-star.svg"
                },
                cx,
            )
            .flex_none()
            .when(!session.favorite, |star| {
                star.invisible().group_hover(group.clone(), |s| s.visible())
            });
        let icon = match &session.favicon {
            Some(image) => img(image.clone())
                .debug_selector(move || format!("fleet-session-favicon-{index}-{row}"))
                .size(px(FAVICON))
                .flex_none()
                .rounded(px(3.))
                .into_any_element(),
            None => div()
                .debug_selector(move || format!("fleet-session-glyph-{index}-{row}"))
                .flex_none()
                .size(px(FAVICON))
                .flex()
                .items_center()
                .justify_center()
                .child(glyph("icons/terminal.svg", bezel.text_muted))
                .into_any_element(),
        };
        // r4: a machine away for 8 s keeps its last known rows, muted and tagged.
        let away = self.session_away(session).is_some();
        let name = name_column()
            .debug_selector(move || format!("fleet-session-name-{index}-{row}"))
            .flex()
            .items_center()
            .gap(px(SPACE * 1.5))
            .child(
                div()
                    .debug_selector(move || format!("fleet-session-label-{index}-{row}"))
                    .min_w_0()
                    .truncate()
                    .text_style(TextStyle::Body)
                    .when(away, |label| label.text_color(bezel.text_muted))
                    .children(design::ink_probe(move || {
                        format!("fleet-session-label-{index}-{row}")
                    }))
                    .child(crate::sidebar::label_text(&session.name)),
            )
            .when(away, |line| {
                line.child(
                    div()
                        .debug_selector(move || format!("fleet-session-away-{index}-{row}"))
                        .flex_none()
                        .text_style(TextStyle::Callout)
                        .text_color(bezel.text_muted)
                        .child("away"),
                )
            })
            .when(session.active, |line| {
                // Plain words, not a pill: one box fewer on the row.
                line.child(
                    div()
                        .flex_none()
                        .text_style(TextStyle::Callout)
                        .text_color(bezel.text_muted)
                        .debug_selector(move || format!("fleet-session-attached-{index}-{row}"))
                        .children(design::ink_probe(move || {
                            format!("fleet-session-attached-{index}-{row}")
                        }))
                        .child("attached"),
                )
            });
        // The session's agents, in their own column (#746).
        let agents = agents_column()
            .debug_selector(move || format!("fleet-session-agents-{index}-{row}"))
            .children(self.fleet_session_agents(index, row, session, cx));
        let layout = layout(session);
        div()
            .id(("fleet-session", index * 128 + row))
            .group(group)
            .debug_selector(move || format!("fleet-session-{index}-{row}"))
            .h(px(ROW_HEIGHT))
            .w_full()
            .px(px(ROW_GAP))
            .flex()
            .items_center()
            .gap(px(ROW_GAP))
            .min_w_0()
            .rounded(px(bezel_theme::Theme::control_radius()))
            .when(cursor, |d| d.bg(bezel.card_selected_bg()))
            .when(enabled && !cursor, |d| d.hover(move |d| d.bg(hover)))
            .when(enabled, |d| d.cursor_pointer())
            .child(star)
            .child(icon)
            .child(name_and_agents().child(name).child(agents))
            .child(
                div()
                    .debug_selector(move || format!("fleet-session-status-{index}-{row}"))
                    .flex_none()
                    .w(px(LAYOUT_WIDTH))
                    .text_style(TextStyle::Callout)
                    .text_color(bezel.text_muted)
                    .children(design::ink_probe(move || {
                        format!("fleet-session-status-{index}-{row}")
                    }))
                    .child(if enabled {
                        layout
                    } else {
                        "Unavailable".into()
                    }),
            )
            .child(
                div()
                    .debug_selector(move || format!("fleet-session-active-{index}-{row}"))
                    .flex_none()
                    .w(px(ACTIVE_WIDTH))
                    .flex()
                    .justify_end()
                    .text_style(TextStyle::Callout)
                    .text_color(bezel.text_muted)
                    .children(design::ink_probe(move || {
                        format!("fleet-session-active-{index}-{row}")
                    }))
                    .children(session.last_activity.map(|then| last_active(now, then))),
            )
            // The ↵ hint holds its width on every row so the columns line up.
            .child(
                div()
                    .flex_none()
                    .w(px(HINT_WIDTH))
                    .flex()
                    .justify_end()
                    .when(cursor, |cell| {
                        cell.child(
                            bezel_ui::popover::kbd_hint(&bezel, "↵")
                                .debug_selector(move || {
                                    format!("fleet-session-enter-{index}-{row}")
                                })
                                .text_color(bezel.text_muted)
                                .children(design::ink_probe(move || {
                                    format!("fleet-session-enter-{index}-{row}")
                                })),
                        )
                    }),
            )
            .on_click(cx.listener(move |view, _, window, cx| {
                cx.stop_propagation();
                if let Some(token) = &token {
                    view.open_fleet_session(request, token, window, cx);
                }
            }))
            .into_any_element()
    }

    /// The session's agents, inline after its name (#746): one chip per agent
    /// with its mark, its name and its state on one line, up to
    /// [`AGENT_CHIPS`] of them, then "+N" for more. A click opens that agent.
    fn fleet_session_agents(
        &self,
        index: usize,
        row: usize,
        session: &browser::fleet::Session,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(roster) = self.browser_state.home_agents.as_ref() else {
            return Vec::new();
        };
        let Some(live) = session.session_id.as_deref() else {
            return Vec::new();
        };
        // Live ids repeat across machines: an agent belongs to the row of the
        // machine that observed it, not to every namesake.
        let machine = self.browser_state.fleet.as_ref();
        let machine = machine.and_then(|f| f.groups.get(index)).map(|g| &*g.id);
        let agents: Vec<_> = roster
            .rows
            .iter()
            .filter(|r| r.session_id == live && machine.is_none_or(|m| r.observed_on(m)))
            .collect();
        let more = agents.len().saturating_sub(AGENT_CHIPS);
        let bezel = self.home_palette();
        // An away machine's agents are last known too (#360's away, r4),
        // judged by the machine each agent was observed on (#366).
        let mut chips: Vec<AnyElement> = agents
            .iter()
            .take(AGENT_CHIPS)
            .enumerate()
            .map(|(n, agent)| {
                let last_known = self.agent_last_known(agent);
                self.fleet_agent_chip(index, row, n, agent, last_known, cx)
            })
            .collect();
        if more > 0 {
            chips.push(
                div()
                    .flex_none()
                    .text_style(TextStyle::Callout)
                    .text_color(bezel.text_muted)
                    .child(format!("+{more}"))
                    .into_any_element(),
            );
        }
        chips
    }

    /// One agent's chip: a 22 pt outlined capsule with the harness mark, the
    /// agent's name and "· Done", "· Idle" or the spinner and "Working"; on
    /// the accent wash, its words in the accent, when it needs input.
    fn fleet_agent_chip(
        &self,
        index: usize,
        row: usize,
        n: usize,
        agent: &browser::home_agents::Row,
        last_known: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(roster) = self.browser_state.home_agents.as_ref() else {
            return div().into_any_element();
        };
        let bezel = self.home_palette();
        let request = self.browser_request;
        let revision = roster.revision;
        let key = agent.key.clone();
        let enabled = self.browser_commands.is_some() && roster.available(&key);
        let unavailable = !agent.available
            || !matches!(
                roster.phase,
                browser::home_agents::Phase::Live | browser::home_agents::Phase::Partial
            );
        let asks =
            crate::tmux_snapshot::agent_indicator::state_label(agent, unavailable) == "Needs input";
        let (wash, ink) = needs_input_chip(&self.theme(), self.canvas());
        // The first chip keeps the selectors tests and the keyboard know.
        let suffix = if n == 0 {
            format!("{index}-{row}")
        } else {
            format!("{index}-{row}-{n}")
        };
        let badge = suffix.clone();
        let (chip_id, probe_id, asks_id, chat_id) = (
            format!("fleet-session-agent-{suffix}"),
            format!("fleet-session-agent-{suffix}"),
            format!("fleet-session-asks-{suffix}"),
            format!("fleet-session-chat-{suffix}"),
        );
        let mark = bezel_ui::icons::icon(bezel_ui::icons::Icon::asset(
            crate::tmux_snapshot::pane_chrome::agent_icon_path(agent.harness.as_deref()),
        ))
        .size(px(CHIP_MARK))
        .flex_none()
        .text_color(if asks { rgb(ink).into() } else { bezel.text });
        // A chat wears the chat badge on its agent's mark; a terminal agent
        // keeps the bare mark (#895 decision 6).
        let mark = match agent.chat {
            Some(_) => div()
                .debug_selector(move || chat_id.clone())
                .relative()
                .flex_none()
                .size(px(CHIP_MARK))
                .child(mark)
                .child(
                    crate::chat_kit::mark::chat_badge(CHIP_MARK, &bezel)
                        .debug_selector(move || format!("fleet-session-chat-badge-{badge}")),
                )
                .into_any_element(),
            None => mark.into_any_element(),
        };
        div()
            .id(SharedString::from(chip_id.clone()))
            .debug_selector(move || chip_id.clone())
            .flex_none()
            .flex()
            .items_center()
            .gap(px(5.))
            .text_style(TextStyle::Callout)
            .h(px(22.))
            .pl(px(6.))
            .pr(px(8.))
            .rounded_full()
            .border_1()
            .map(|chip| match asks {
                true => chip
                    .border_color(transparent_black())
                    .bg(rgb(wash))
                    .text_color(rgb(ink)),
                false => chip.border_color(bezel.border),
            })
            .child(mark)
            .child(
                div()
                    .max_w(px(CHIP_NAME_MAX))
                    .truncate()
                    .when(!asks, |name| name.text_color(bezel.text))
                    .children(design::ink_probe(move || probe_id.clone()))
                    .child(crate::sidebar::label_text(&agent.name)),
            )
            .map(|chip| match asks {
                true => chip.child(
                    div()
                        .debug_selector(move || asks_id.clone())
                        .font_weight(FontWeight::MEDIUM)
                        .children(design::ink_probe({
                            let asks_id = format!("fleet-session-asks-{suffix}");
                            move || asks_id.clone()
                        }))
                        // Full strength, but tagged when it may be old (#362).
                        .map(|asks| {
                            // A chat names the permission it waits on (#896).
                            let mut words = match agent
                                .chat
                                .as_ref()
                                .and_then(|chat| chat.status_text.as_deref())
                            {
                                Some(text) => format!("· Needs input: {text}"),
                                None => "· Needs input".into(),
                            };
                            if last_known {
                                words.push_str(&format!(
                                    " · {}",
                                    crate::tmux_snapshot::agent_indicator::LAST_KNOWN
                                ));
                            }
                            let key = format!("fleet-session-asks-{suffix}");
                            asks.children(design::text_probe(move || key.clone(), words.clone()))
                                .child(words)
                        }),
                ),
                false => chip.child(self.agent_chip_state(
                    agent,
                    unavailable,
                    last_known,
                    format!("fleet-session-state-{suffix}"),
                )),
            })
            .when(enabled, |line| {
                line.cursor_pointer()
                    .on_click(cx.listener(move |view, _, window, cx| {
                        cx.stop_propagation();
                        view.home_agent_select(request, revision, &key, window, cx);
                    }))
            })
            .into_any_element()
    }

    /// The table's column labels, once at its top, on the rows' tracks.
    pub(super) fn fleet_column_header(&self) -> Div {
        let bezel = self.home_palette();
        div()
            .debug_selector(|| "fleet-columns".into())
            .px(px(ROW_GAP))
            .pb(px(4.))
            .flex()
            .items_center()
            .gap(px(ROW_GAP))
            .min_w_0()
            .text_style(TextStyle::Caption)
            .text_color(bezel.text_muted)
            // In line with the session names, past the star and the icon.
            .child(
                div()
                    .flex_none()
                    .w(px(bezel_theme::Theme::BUTTON_HEIGHT + ROW_GAP + FAVICON)),
            )
            .child(
                name_and_agents()
                    .child(
                        name_column()
                            // Inside a cell: a probe beside the cells would
                            // take a gap and move the columns in tests.
                            .children(design::ink_probe(|| "fleet-columns".into()))
                            .child("Session"),
                    )
                    .child(
                        agents_column()
                            .debug_selector(|| "fleet-columns-agents".into())
                            .child("Agents"),
                    ),
            )
            .child(div().flex_none().w(px(LAYOUT_WIDTH)).child("Windows"))
            .child(
                div()
                    .flex_none()
                    .w(px(ACTIVE_WIDTH))
                    .flex()
                    .justify_end()
                    .child("Last active"),
            )
            .child(div().flex_none().w(px(HINT_WIDTH)))
    }
}

/// A chip's mark, a chat's badged one included: 12 pt.
const CHIP_MARK: f32 = 12.;

/// A needs-input chip's wash and the ink of its words: the attention
/// colour at 14% over the canvas, and that colour moved only as far as it
/// must to read at 4.6:1 on the wash.
pub(super) fn needs_input_chip(theme: &crate::config::Theme, canvas: u32) -> (u32, u32) {
    let accent = crate::tmux_snapshot::agent_indicator::attention_ink(theme);
    let wash = pack(bezel_theme::flatten(
        Hsla::from(rgb(accent)).opacity(0.14),
        rgb(canvas).into(),
    ));
    (wash, crate::contrast::ink(accent, &[wash], 4.6))
}

/// The name and agents columns' shared box (#746): the width the fixed
/// columns leave, the same in the header and every row.
fn name_and_agents() -> Div {
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .items_center()
        .gap(px(ROW_GAP))
}

/// The name column: what the agents column leaves.
fn name_column() -> Div {
    div().flex_1().min_w(px(NAME_MIN)).overflow_hidden()
}

/// The agents column: half the shared box, between the names' minimum and
/// its own width, so it sits
/// at the same place in the header and in every row, whatever they hold.
fn agents_column() -> Div {
    div()
        .flex_none()
        .w(relative(0.5))
        .max_w(px(AGENTS_WIDTH))
        // Room for one agent's mark and state in the narrowest window.
        .min_w(px(NAME_MIN))
        .overflow_hidden()
        .flex()
        .items_center()
        // Chips sit 6 pt apart, as in the mockup.
        .gap(px(6.))
}

/// A session's windows and panes; a version 1 daemon reports panes only. A
/// session over the native pane limit shows its pane count and that it can't
/// be opened here; selecting it says what to do instead.
pub(super) fn layout(session: &browser::fleet::Session) -> String {
    if browser::too_many_panes(session.pane_count, session.largest_window) {
        return format!(
            "{} · {}",
            panes(session.pane_count),
            browser::TOO_MANY_PANES
        );
    }
    let layout = match session.window_count {
        Some(windows) => format!(
            "{} · {}",
            crate::plural::count(windows, "window", "windows"),
            panes(session.pane_count)
        ),
        None => panes(session.pane_count),
    };
    if browser::window_too_large(session.pane_count, session.largest_window) {
        return format!("{layout} · {}", browser::WINDOW_TOO_LARGE);
    }
    layout
}

/// When a session was last active, said the way a person would.
/// Which words [`last_active`] gives, as a number: equal exactly when the
/// words are. The table's key hashes it, so a row is drawn again when its
/// words change and not before.
pub(super) fn last_active_step(now: i64, then: i64) -> (u8, i64) {
    let ago = (now - then).max(0);
    match ago {
        0..60 => (0, 0),
        60..3600 => (1, ago / 60),
        3600..86_400 => (2, ago / 3600),
        86_400..172_800 => (3, 0),
        _ if ago < 7 * 86_400 => (4, ago / 86_400),
        _ if ago < 14 * 86_400 => (5, 0),
        _ => (6, ago / (7 * 86_400)),
    }
}

pub(super) fn last_active(now: i64, then: i64) -> String {
    let ago = (now - then).max(0);
    match ago {
        0..60 => "now".into(),
        60..3600 => format!("{} min ago", ago / 60),
        3600..86_400 => format!("{} h ago", ago / 3600),
        86_400..172_800 => "yesterday".into(),
        _ if ago < 7 * 86_400 => format!("{} days ago", ago / 86_400),
        _ if ago < 14 * 86_400 => "last week".into(),
        _ => format!("{} weeks ago", ago / (7 * 86_400)),
    }
}
