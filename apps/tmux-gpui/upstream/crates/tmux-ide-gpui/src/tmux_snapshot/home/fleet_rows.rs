//! A row of Home's session table (#705, Option A) and the table's column
//! labels: the favicon, the name, the session's agent, windows and panes,
//! and when it was last active.
use super::chip_fit::{self, Fit, Shown};
use super::fleet::{
    ACTIVE_WIDTH, AGENTS_WIDTH, FAVICON, HINT_WIDTH, ROW_GAP, ROW_HEIGHT, glyph, panes,
};
use super::tracks::{Layout, NAME_MIN, Tracks};
use super::*;
use crate::tmux_snapshot::agent_indicator;

impl SnapshotView {
    /// One session row with no rule (#705, Option A): the star (shown
    /// on a favourite, or under the pointer), the project's favicon or the
    /// terminal glyph, the name with "attached" and its agent, then windows
    /// and panes, when it was last active, and the keyboard row's ↵ hint.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn fleet_session_row(
        &self,
        index: usize,
        row: usize,
        session: &browser::fleet::Session,
        cursor: bool,
        now: i64,
        tracks: Tracks,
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
        let has_agents = !self.fleet_session_agents(index, session).is_empty();
        // Where the columns are tight a name with agents beside it has no
        // room to share with "attached".
        let attached = session.active && (!has_agents || tracks.layout == Some(Layout::Whole));
        let name = name_column()
            .debug_selector(move || format!("fleet-session-name-{index}-{row}"))
            .flex()
            .items_center()
            .gap(px(lattice::GAP))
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
            .children(
                too_large(session)
                    .filter(|_| enabled)
                    .map(|why| too_large_mark((index, row), why, &bezel)),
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
            .when(attached, |line| {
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
        // The session's agents, in their own column (#746). Without any, the
        // name takes the column's room.
        let agents = has_agents.then(|| {
            let (view, session) = (cx.entity(), session.clone());
            agents_column(tracks)
                .debug_selector(move || format!("fleet-session-agents-{index}-{row}"))
                .h(px(CHIP_HEIGHT))
                // The chips' words are chosen when the column's width is known.
                .child(
                    canvas(
                        move |bounds, window, cx| {
                            let mut chips = view.update(cx, |view, cx| {
                                let room = bounds.size.width;
                                view.fleet_chips((index, row), &session, tracks, room, window, cx)
                            });
                            chips.prepaint_as_root(bounds.origin, bounds.size.into(), window, cx);
                            chips
                        },
                        |_, mut chips, window, cx| chips.paint(window, cx),
                    )
                    .size_full(),
                )
        });
        let layout = tracks
            .layout
            .map(|shown| (shown.width(), layout(session, shown)));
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
            .rounded(px(lattice::size::BUTTON_RADIUS))
            .when(cursor, |d| d.bg(bezel.card_selected_bg()))
            .when(enabled && !cursor, |d| d.hover(move |d| d.bg(hover)))
            .when(enabled, |d| d.cursor_pointer())
            .child(star)
            .child(icon)
            .child(name_and_agents().child(name).children(agents))
            .children(layout.map(|(width, layout)| {
                div()
                    .debug_selector(move || format!("fleet-session-status-{index}-{row}"))
                    .flex_none()
                    .w(px(width))
                    .text_style(TextStyle::Callout)
                    .text_color(bezel.text_muted)
                    .children(design::ink_probe(move || {
                        format!("fleet-session-status-{index}-{row}")
                    }))
                    .child(if enabled {
                        layout
                    } else {
                        "Unavailable".into()
                    })
            }))
            .children(tracks.last_active.then(|| {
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
                    .children(session.last_activity.map(|then| last_active(now, then)))
            }))
            // The ↵ hint holds its width on every row so the columns line up.
            .children(tracks.last_active.then(|| {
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
                    })
            }))
            .on_click(cx.listener(move |view, _, window, cx| {
                cx.stop_propagation();
                if let Some(token) = &token {
                    view.open_fleet_session(request, token, window, cx);
                }
            }))
            .into_any_element()
    }

    /// The session's agents, the most urgent first (#1028).
    fn fleet_session_agents(
        &self,
        index: usize,
        session: &browser::fleet::Session,
    ) -> Vec<Shown<'_>> {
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
        let mut agents: Vec<_> = roster
            .rows
            .iter()
            .filter(|r| r.session_id == live && machine.is_none_or(|m| r.observed_on(m)))
            .map(|agent| Shown {
                agent,
                unavailable: unavailable(roster, agent),
                // An away machine's agents are last known too (#360's away,
                // r4), judged by the machine each was observed on (#366).
                last_known: self.agent_last_known(agent),
            })
            .collect();
        // Stable: agents in the same state keep the roster's order.
        agents.sort_by_key(|shown| agent_indicator::urgency(shown.agent, shown.unavailable));
        agents
    }

    /// The session's agents, inline after its name (#746): one chip per agent
    /// with its mark, its name and its state on one line, up to
    /// [`Tracks::agents`] of them, then "+N" for more. The most urgent come
    /// first, so "+N" never hides one that needs you behind one that doesn't
    /// (#1028). A click opens that agent.
    fn fleet_chips(
        &self,
        (index, row): (usize, usize),
        session: &browser::fleet::Session,
        tracks: Tracks,
        room: Pixels,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut agents = self.fleet_session_agents(index, session);
        let hidden: Vec<_> = agents
            .split_off(tracks.agents.min(agents.len()))
            .iter()
            .map(|shown| {
                let state =
                    agent_indicator::said_state(shown.agent, shown.unavailable, shown.last_known);
                format!("{}, {state}", shown.agent.name)
            })
            .collect();
        let bezel = self.home_palette();
        let more = (!hidden.is_empty()).then(|| format!("+{}", hidden.len()));
        let room = more.as_ref().map_or(room, |more| {
            let style = gpui::TextStyle {
                font_size: px(TextStyle::Callout.painted()).into(),
                font_weight: TextStyle::Callout.weight(),
                ..window.text_style()
            };
            let more = crate::tmux_snapshot::cut::width(more, &style, window);
            room - more - px(chip_fit::BETWEEN)
        });
        let fits = chip_fit::fit(&agents, tracks.agent_names, room, window);
        div()
            .size_full()
            .flex()
            .items_center()
            .gap(px(chip_fit::BETWEEN))
            .children(
                agents
                    .iter()
                    .zip(fits)
                    .enumerate()
                    .map(|(n, (shown, fit))| {
                        self.fleet_agent_chip((index, row, n), shown, fit, tracks.agent_names, cx)
                    }),
            )
            .children(more.map(|more| {
                let names: SharedString = hidden.join("\n").into();
                div()
                    .id(SharedString::from(format!(
                        "fleet-session-more-{index}-{row}"
                    )))
                    .debug_selector(move || format!("fleet-session-more-{index}-{row}"))
                    .role(Role::Label)
                    .aria_label(format!(
                        "{}: {}",
                        crate::plural::count(hidden.len() as u64, "more agent", "more agents"),
                        hidden.join("; ")
                    ))
                    .tooltip(move |_, cx| {
                        crate::tmux_snapshot::glass_ink::wrapped_tooltip(names.clone(), cx)
                    })
                    .flex_none()
                    .text_style(TextStyle::Callout)
                    .text_color(bezel.text_muted)
                    .child(more)
            }))
            .into_any_element()
    }

    /// One agent's chip: a 22 pt outlined capsule with the harness mark, the
    /// agent's name and "· Done", "· Idle" or the spinner and "Working"; on
    /// the accent wash, its words in the accent, when it needs input. The
    /// name and a permission's title give way before the state does; what
    /// may be cut, or has no room at all (`named`), the tooltip has.
    fn fleet_agent_chip(
        &self,
        (index, row, n): (usize, usize, usize),
        shown: &Shown,
        fit: Fit,
        named: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(roster) = self.browser_state.home_agents.as_ref() else {
            return div().into_any_element();
        };
        let &Shown {
            agent,
            unavailable,
            last_known,
        } = shown;
        let bezel = self.home_palette();
        let request = self.browser_request;
        let revision = roster.revision;
        let key = agent.key.clone();
        let enabled = self.browser_commands.is_some() && roster.available(&key);
        let asks = shown.asks();
        let (wash, ink) = needs_input_chip(&self.theme(), self.canvas());
        let said = agent_indicator::said_state(agent, unavailable, last_known);
        let spoken: SharedString = format!("{}, {said}", agent.name).into();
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
        .size(px(chip_fit::MARK))
        .flex_none()
        .text_color(if asks { rgb(ink).into() } else { bezel.text });
        // A chat wears the chat badge on its agent's mark; a terminal agent
        // keeps the bare mark (#895 decision 6).
        let mark = match agent.chat {
            Some(_) => div()
                .debug_selector(move || chat_id.clone())
                .relative()
                .flex_none()
                .size(px(chip_fit::MARK))
                .child(mark)
                .child(
                    crate::chat_kit::mark::chat_badge(chip_fit::MARK, &bezel)
                        .debug_selector(move || format!("fleet-session-chat-badge-{badge}")),
                )
                .into_any_element(),
            None => mark.into_any_element(),
        };
        div()
            .id(SharedString::from(chip_id.clone()))
            .debug_selector(move || chip_id.clone())
            .flex_none()
            .whitespace_nowrap()
            .flex()
            .items_center()
            .gap(px(chip_fit::PARTS))
            .text_style(TextStyle::Callout)
            .h(px(CHIP_HEIGHT))
            .pl(px(chip_fit::START))
            .pr(px(chip_fit::END))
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
            .when(!named || fit.is_cut, |chip| {
                chip.role(Role::Button)
                    .aria_label(spoken.clone())
                    .tooltip(move |_, cx| {
                        crate::tmux_snapshot::glass_ink::wrapped_tooltip(spoken.clone(), cx)
                    })
            })
            .children(named.then(|| {
                let name_id = format!("fleet-session-chip-name-{suffix}");
                div()
                    .debug_selector(move || name_id.clone())
                    .flex_none()
                    .when(!asks, |name| name.text_color(bezel.text))
                    .children(design::ink_probe(move || probe_id.clone()))
                    .child(crate::sidebar::label_text(&fit.name))
            }))
            .map(|chip| match asks {
                true => chip.child(
                    div()
                        .flex_none()
                        .flex()
                        .child(
                            // Never cut, whatever follows it (#1028).
                            div()
                                .debug_selector(move || asks_id.clone())
                                .flex_none()
                                .font_weight(FontWeight::MEDIUM)
                                .children(design::ink_probe({
                                    let asks_id = format!("fleet-session-asks-{suffix}");
                                    move || asks_id.clone()
                                }))
                                .children(design::text_probe(
                                    {
                                        let asks_id = format!("fleet-session-asks-{suffix}");
                                        move || asks_id.clone()
                                    },
                                    format!("· {said}"),
                                ))
                                .child(chip_fit::NEEDS_INPUT),
                        )
                        // A chat names the permission it waits on (#896), and a
                        // state that may be old is tagged (#362), at full
                        // strength.
                        .children((!fit.after.is_empty()).then(|| {
                            let id = format!("fleet-session-after-{suffix}");
                            div()
                                .debug_selector(move || id.clone())
                                .flex_none()
                                // A permission's colon stands against the state.
                                .when(!fit.after.starts_with(':'), |after| {
                                    after.ml(px(chip_fit::PARTS))
                                })
                                .font_weight(FontWeight::MEDIUM)
                                .child(fit.after)
                        })),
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
    pub(super) fn fleet_column_header(&self, tracks: Tracks) -> Div {
        let bezel = self.home_palette();
        div()
            .debug_selector(|| "fleet-columns".into())
            .px(px(ROW_GAP))
            .pb(px(lattice::TIGHT))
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
                        agents_column(tracks)
                            .debug_selector(|| "fleet-columns-agents".into())
                            .child("Agents"),
                    ),
            )
            .children(tracks.layout.map(|layout| {
                div().flex_none().w(px(layout.width())).child(match layout {
                    Layout::Whole => "Windows",
                    Layout::Panes => "Panes",
                })
            }))
            .when(tracks.last_active, |header| {
                header
                    .child(
                        div()
                            .flex_none()
                            .w(px(ACTIVE_WIDTH))
                            .flex()
                            .justify_end()
                            .child("Last active"),
                    )
                    .child(div().flex_none().w(px(HINT_WIDTH)))
            })
    }
}

const CHIP_HEIGHT: f32 = 22.;

/// A needs-input chip's wash and the ink of its words: the attention
/// colour at 14% over the canvas, and that colour moved only as far as it
/// must to read at 4.6:1 on the wash.
pub(super) fn needs_input_chip(theme: &crate::config::Theme, canvas: u32) -> (u32, u32) {
    let accent = agent_indicator::attention_ink(theme);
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
fn agents_column(tracks: Tracks) -> Div {
    div()
        .flex_none()
        .w(relative(0.5))
        .max_w(px(AGENTS_WIDTH))
        .min_w(px(tracks.agents_min))
        .overflow_hidden()
        .flex()
        .items_center()
        .gap(px(lattice::SNUG))
}

/// Whether an agent's state can't be known now, and reads "Unavailable".
fn unavailable(roster: &browser::home_agents::Roster, agent: &browser::home_agents::Row) -> bool {
    use browser::home_agents::Phase;
    !agent.available || !matches!(roster.phase, Phase::Live | Phase::Partial)
}

/// Why a session, or a window of it, won't open here, in the words of the
/// notice that selecting it shows; `None` when it opens.
pub(super) fn too_large(session: &browser::fleet::Session) -> Option<String> {
    let (count, largest) = (session.pane_count, session.largest_window);
    let most = browser::NATIVE_STREAM_MAX_PANES;
    if !browser::too_many_panes(count, largest) && !browser::window_too_large(count, largest) {
        return None;
    }
    Some(match largest.filter(|count| *count > 0) {
        Some(largest) => format!(
            "The largest window has {largest} panes. This app opens windows with up to {most}."
        ),
        None => {
            format!("This session has {count} panes. This app opens sessions with up to {most}.")
        }
    })
}

/// The small mark a too-large session's row wears (#1028): "!" in a ring,
/// `why` in its tooltip.
fn too_large_mark(
    (index, row): (usize, usize),
    why: String,
    bezel: &bezel_theme::Theme,
) -> AnyElement {
    let why: SharedString = why.into();
    div()
        .id(SharedString::from(format!(
            "fleet-session-too-large-{index}-{row}"
        )))
        .debug_selector(move || format!("fleet-session-too-large-{index}-{row}"))
        .role(Role::Image)
        .aria_label(why.clone())
        .tooltip(move |_, cx| crate::tmux_snapshot::glass_ink::wrapped_tooltip(why.clone(), cx))
        .flex_none()
        .size(px(lattice::size::ICON))
        .flex()
        .items_center()
        .justify_center()
        .rounded_full()
        .border_1()
        .border_color(bezel.text_muted)
        .text_style(TextStyle::Caption)
        .text_color(bezel.text_muted)
        .child("!")
        .into_any_element()
}

/// A session's windows and panes; a version 1 daemon reports panes only. One
/// too large to open here wears [`too_large_mark`].
pub(super) fn layout(session: &browser::fleet::Session, shown: Layout) -> String {
    if shown == Layout::Panes {
        return panes(session.pane_count);
    }
    match session.window_count {
        Some(windows) => format!(
            "{} · {}",
            crate::plural::count(windows, "window", "windows"),
            panes(session.pane_count)
        ),
        None => panes(session.pane_count),
    }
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
