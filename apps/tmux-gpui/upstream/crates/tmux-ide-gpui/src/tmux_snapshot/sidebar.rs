//! Session navigation, matching the TUI shell. Windows belong to the workspace strip.
#[path = "sidebar/activity.rs"]
pub(in crate::tmux_snapshot) mod activity;
#[path = "sidebar/control_focus.rs"]
mod control_focus;
#[path = "sidebar/footer.rs"]
mod footer;
#[path = "sidebar/hierarchy.rs"]
mod hierarchy;
#[path = "sidebar/keyboard.rs"]
mod keyboard;
#[path = "sidebar/kind_words.rs"]
mod kind_words;
#[path = "sidebar/pane_row.rs"]
pub(in crate::tmux_snapshot) mod pane_row;
#[path = "sidebar/panes.rs"]
pub(in crate::tmux_snapshot) mod panes;
#[path = "sidebar/resize.rs"]
pub(in crate::tmux_snapshot) mod resize;
#[path = "sidebar/reveal.rs"]
mod reveal;
#[path = "sidebar/window.rs"]
pub(in crate::tmux_snapshot) mod window;
use crate::typography::{self, Typeset as _};
use crate::{config::Theme, lattice, tmux_snapshot::browser};
pub(in crate::tmux_snapshot) use footer::height as footer_height;
use gpui::{prelude::*, *};
pub(in crate::tmux_snapshot) use keyboard::Keyboard;
pub(super) use keyboard::focus_shortcut;
pub(in crate::tmux_snapshot) use kind_words::{KindWords, kind_words};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(in crate::tmux_snapshot) enum Target {
    /// The sidebar's Home row (#746).
    Home,
    /// An agent on Home's roster, under its project (#746).
    HomeAgent {
        revision: u64,
        key: String,
    },
    FleetAgent {
        scope: u64,
        revision: u64,
        key: String,
    },
    Session(String),
    FleetSession {
        machine: String,
        id: String,
        session: String,
        server: Option<(String, String)>,
        selection: String,
    },
    Pane {
        session: String,
        id: String,
    },
}
/// How a row reads in the sidebar: a machine's heading over its projects
/// (#1028), a project's heading, a window's subheading inside the open
/// project, or an item (a pane, an agent).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(in crate::tmux_snapshot) enum Kind {
    Machine,
    Heading,
    Window,
    #[default]
    Item,
}
#[derive(Debug, Default)]
pub(in crate::tmux_snapshot) struct Row {
    pub label: String,
    pub pane_count: Option<String>,
    pub selected: bool,
    pub target: Option<Target>,
    /// The machine a project is on, where there are several: spoken only,
    /// since the heading over it shows it.
    pub on: Option<String>,
    pub agent: Option<String>,
    pub icon: Option<&'static str>,
    pub favorite: Option<(Option<String>, bool)>,
    pub summary: Option<String>,
    pub attention: usize,
    pub kind: Kind,
    /// A heading's project favicon.
    pub favicon: Option<std::sync::Arc<Image>>,
    /// A heading's muted aside: that a machine or a session is away.
    pub aside: Option<String>,
    /// A pane row's pane: its agent state and its menu.
    pub pane: Option<String>,
    /// Listed from a remote machine that is away (r4): muted ink.
    pub away: bool,
    /// Its agent state may be old (#362): this Mac's agent lane is paused for
    /// a drop that showed its words, or the machine is away. The badge and
    /// the spoken label say "last known".
    pub last_known: bool,
    /// Which agent an agent's row is, where its name doesn't say.
    pub words: Option<KindWords>,
    /// The whole row's tooltip, where a part of it can be out of sight: a
    /// pane row's state goes while its … button shows.
    pub tip: Option<String>,
    /// More room above it: a project after another one (#1028).
    pub spaced: bool,
    /// A pane under its window's own row: it starts a step further in.
    pub nested: bool,
    /// The keyboard is on it, so a pane row's … button shows.
    pub keyboard: bool,
}
impl Row {
    /// The session a heading stands for, by its key in the fleet.
    pub(in crate::tmux_snapshot) fn session(&self) -> Option<&str> {
        match &self.target {
            Some(Target::FleetSession { id, .. }) => Some(id),
            _ => None,
        }
    }
}
pub(in crate::tmux_snapshot) fn rows(state: &browser::State) -> Vec<Row> {
    rows_at(state, std::time::Instant::now())
}
/// The rows as of `now`: a remote machine that is away reads as before for
/// 8 s, as the footer slot does, and then as away (r4).
pub(in crate::tmux_snapshot) fn rows_at(
    state: &browser::State,
    now: std::time::Instant,
) -> Vec<Row> {
    let mut rows = unspaced(state, now);
    for index in 1..rows.len() {
        rows[index].spaced =
            rows[index].kind == Kind::Heading && rows[index - 1].kind != Kind::Machine;
    }
    rows
}
fn unspaced(state: &browser::State, now: std::time::Instant) -> Vec<Row> {
    if let Some(fleet) = &state.fleet {
        return hierarchy::rows(state, fleet, now);
    }
    let mut out = Vec::new();
    for session in &state.sessions {
        let open = state.selected_session.as_ref() == Some(&session.id);
        out.push(Row {
            label: session.label.clone(),
            selected: open,
            target: Some(Target::Session(session.id.clone())),
            kind: Kind::Heading,
            icon: Some(PROJECT_ICON),
            ..Row::default()
        });
        if open && state.surface == browser::Surface::Workspace {
            out.extend(panes::rows(state));
        }
    }
    out
}

pub(super) fn current(state: &browser::State, target: &Target) -> bool {
    match target {
        Target::FleetAgent { .. } | Target::FleetSession { .. } | Target::HomeAgent { .. } => {
            rows(state)
                .iter()
                .any(|r| r.target.as_ref() == Some(target))
        }
        Target::Home => true,
        Target::Session(id) => state.sessions.iter().any(|s| &s.id == id),
        Target::Pane { session, id } => {
            state.selected_session.as_ref() == Some(session)
                && state.sessions.iter().any(|s| &s.id == session)
                && state.panes.iter().any(|p| &p.id == id)
        }
    }
}
#[cfg(test)]
#[path = "sidebar/row_style_tests.rs"]
mod row_style_tests;
#[cfg(test)]
#[path = "sidebar/tests.rs"]
mod tests;
#[cfg(test)]
#[path = "sidebar/text_role_tests.rs"]
mod text_role_tests;

/// A project without a favicon still gets a mark: the terminal glyph.
const PROJECT_ICON: &str = "icons/terminal.svg";
/// How many agents wait on the user, as the "needs input" pill (#746).
fn attention_badge(theme: &Theme, count: usize, index: usize, last_known: bool) -> Div {
    // A count that may be old stays loud, as needs-input does, and says so.
    let words = if last_known {
        format!(
            "{count} · {}",
            crate::tmux_snapshot::agent_indicator::LAST_KNOWN
        )
    } else {
        count.to_string()
    };
    crate::tmux_snapshot::agent_indicator::attention_pill(
        theme,
        crate::tmux_snapshot::agent_indicator::Plate::Sidebar,
        words.clone(),
    )
    .children(crate::tmux_snapshot::design::ink_probe(move || {
        format!("sidebar-badge-{index}")
    }))
    .children(crate::tmux_snapshot::design::text_probe(
        move || format!("sidebar-badge-{index}"),
        words,
    ))
}

/// One size for every row (#1132): what stands above what shows by its ink, its
/// weight and its place, and the selection by its fill.
fn style(kind: Kind) -> typography::Style {
    match kind {
        Kind::Heading | Kind::Machine => typography::TEXT.medium(),
        _ => typography::TEXT,
    }
}

/// One sidebar row on Bezel's nav-row recipe (`widgets::Layout::nav_row`):
/// the selected row takes a soft fill, an unselected row fades in
/// `row_hover` under the pointer. Bezel's `nav_row`
/// itself draws a single truncated label; these rows also carry the painted
/// label probe, a count line and badges, so they are composed from the same
/// parts. Visual selection describes the catalog only and never grants input
/// authority.
pub(super) fn render_row(
    index: usize,
    row: &Row,
    theme: &Theme,
    bezel: &bezel_theme::Theme,
    painter: bezel_motion::Painter,
) -> Stateful<Div> {
    use crate::tmux_snapshot::faded::{Cover, faded};
    // Text on the frosted chrome keeps 4.5:1 whatever the desktop behind it.
    // Ink that reads on the row's own fill (selected or hovered) as well as
    // on the frosted chrome, whatever the desktop behind it.
    // An open project's own rows say which of them is selected.
    let selected = row.selected && row.kind != Kind::Heading;
    let (label, muted) = match selected {
        true => crate::tmux_snapshot::ink::selected(theme),
        false => crate::tmux_snapshot::design::row_ink(theme),
    };
    let machine = row.kind == Kind::Machine;
    let heading = row.kind == Kind::Heading;
    let window = row.kind == Kind::Window;
    let session = !heading
        && !machine
        && !window
        && (matches!(
            row.target,
            Some(Target::Session(_) | Target::FleetSession { .. })
        ) || row.favorite.is_some());
    // What is inside a session starts where the session's name does (#1028).
    let pane =
        !heading && !machine && !window && !session && (row.pane.is_some() || row.agent.is_some());
    // Only a one-line row is held to the row's height.
    let one_line = row.pane_count.is_none() && (heading || machine || row.summary.is_none());
    // A pane row's … button shows over its end.
    let cover = row
        .pane
        .is_some()
        .then(|| Cover::new(px(pane_row::MORE_ROOM), row.keyboard));
    let line = |words: Option<KindWords>, ink, keep| kind_words::Line {
        index,
        name: row.label.clone(),
        words,
        ink,
        keep,
        tip: row.tip.is_none(),
        cover: cover.clone(),
    };
    let line = match (&row.words, &row.aside) {
        (Some(words), _) => line(Some(words.clone()), Some(rgb(muted)), false),
        (None, Some(aside)) => line(
            Some(KindWords {
                full: aside.clone(),
                short: None,
            }),
            None,
            true,
        ),
        (None, None) => line(None, None, false),
    };
    let fade = bezel_motion::Fade::new(painter, format!("sidebar-row-{index}"));
    let mut element = div()
        .id(("sidebar-row", index))
        .debug_selector(move || format!("tmux-sidebar-row-{index}"))
        .relative()
        .group("session-sidebar-row")
        .flex()
        .items_center()
        .gap(px(lattice::GAP))
        .px(px(lattice::GAP))
        .map(|r| {
            if machine {
                r.h(px(lattice::size::SIDEBAR_HEADING))
                    .pt(px(lattice::BLOCK))
            } else if one_line {
                r.h(px(lattice::size::SIDEBAR_ROW))
            } else {
                r.py(px(lattice::TIGHT))
            }
        })
        .when(row.spaced, |r| r.mt(px(lattice::GAP)))
        .rounded(px(lattice::size::ROW_RADIUS))
        .min_w_0()
        .flex_shrink_0()
        .overflow_hidden()
        // Three inks: the full text on a project and the selection, the
        // middle label ink on other rows, muted on machines and windows.
        // An away machine's rows (r4) take the muted ink too.
        .text_color(rgb(if machine || window || row.away {
            muted
        } else if row.selected || heading {
            label
        } else {
            crate::tmux_snapshot::design::row_label(theme)
        }))
        .typeset(style(row.kind))
        .children(cover.as_ref().map(Cover::track))
        .children(
            mark(index, row, if row.selected { label } else { muted }).or_else(|| {
                (pane || window).then(|| {
                    div()
                        .flex_none()
                        .size(px(lattice::size::ICON))
                        .when(row.nested, |slot| slot.mr(px(lattice::BLOCK)))
                })
            }),
        )
        .child(
            div()
                .debug_selector(move || format!("tmux-sidebar-label-{index}"))
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .overflow_hidden()
                .map(|l| match one_line {
                    true => l.h_full().child(line.render().size_full()),
                    false => l.child(faded(
                        row.label.clone().into(),
                        cover.clone(),
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .child(crate::sidebar::label_text(&row.label))
                            .children(row.aside.as_ref().map(|aside| {
                                div()
                                    .flex_none()
                                    .weight(typography::REGULAR)
                                    .child(format!(" · {aside}"))
                            }))
                            .when(row.aside.is_some(), |l| l.flex().flex_row())
                            .children(crate::tmux_snapshot::design::ink_probe(move || {
                                format!("sidebar-label-{index}")
                            })),
                    )),
                })
                .children(row.summary.as_ref().filter(|_| !heading).map(|summary| {
                    div()
                        .mt(px(lattice::NUDGE))
                        .min_w_0()
                        .max_h(px(32.))
                        .overflow_hidden()
                        .typeset(typography::SMALL)
                        .text_color(rgb(muted))
                        .child(summary.clone())
                        .children(crate::tmux_snapshot::design::ink_probe(move || {
                            format!("sidebar-summary-{index}")
                        }))
                }))
                .children(row.pane_count.as_ref().map(|count| {
                    div()
                        .debug_selector(move || format!("tmux-sidebar-count-{index}"))
                        .min_w_0()
                        .truncate()
                        .typeset(typography::SMALL)
                        .mt(px(lattice::NUDGE))
                        .text_color(rgb(muted))
                        .child(count.clone())
                        .children(crate::tmux_snapshot::design::ink_probe(move || {
                            format!("sidebar-count-{index}")
                        }))
                })),
        );
    if row.attention > 0 && !heading {
        element = element.child(
            attention_badge(theme, row.attention, index, row.last_known)
                .debug_selector(move || format!("tmux-sidebar-attention-{index}")),
        );
    }
    match selected {
        true => element.bg(crate::tmux_snapshot::design::selected_fill(theme)),
        false if row.target.is_some() => {
            element = element.cursor_pointer().bg(bezel_motion::hover_blend(
                &fade,
                bezel.ink(0.0),
                crate::tmux_snapshot::design::row_hover(theme),
            ));
            element
                .interactivity()
                .on_hover(bezel_motion::hover_listener(fade));
            element
        }
        false => element,
    }
}

/// A session's row while its name is typed (#1156): the field stands where the
/// name does.
pub(super) fn name_row(index: usize, row: &Row, theme: &Theme, field: AnyElement) -> Stateful<Div> {
    let (_, muted) = crate::tmux_snapshot::design::row_ink(theme);
    div()
        .id(("sidebar-row", index))
        .debug_selector(move || format!("tmux-sidebar-row-{index}"))
        .flex()
        .items_center()
        .gap(px(lattice::GAP))
        .pl(px(lattice::GAP))
        .h(px(lattice::size::SIDEBAR_ROW))
        .when(row.spaced, |r| r.mt(px(lattice::GAP)))
        .min_w_0()
        .flex_shrink_0()
        .children(mark(index, row, muted))
        .child(field)
}

/// The mark at a row's left edge: a project's favicon, or the row's icon.
fn mark(index: usize, row: &Row, ink: u32) -> Option<Div> {
    let size = px(lattice::size::ICON);
    let slot = div().flex_none().size(size);
    if let Some(image) = row.favicon.clone() {
        return Some(
            slot.debug_selector(move || format!("tmux-sidebar-favicon-{index}"))
                .child(img(image).size(size).rounded(px(FAVICON_RADIUS))),
        );
    }
    let icon = bezel_ui::icons::Icon::asset(row.icon?);
    Some(
        slot.debug_selector(move || format!("tmux-sidebar-glyph-{index}"))
            .child(bezel_ui::icons::icon(icon).size(size).text_color(rgb(ink))),
    )
}
const FAVICON_RADIUS: f32 = 4.;
