// Contains code adapted from crates/gui/src/view/component/transcript.rs (MIT, Copyright (c) 2026 clearloop). See apps/tmux-gpui/THIRD_PARTY_NOTICES.md.
//! Tool calls: a fold of finished steps ("3 steps · read 2 files"), the live
//! call on its own row, and an edit opened onto its unified diff.
use super::{
    model::{DiffLine, Step, StepStatus, ToolKind, fold_failed, fold_summary},
    style,
};
use crate::typography::{self, Typeset as _};
use bezel_theme::Theme;
use bezel_ui::icons::{Icon, glyph};
use gpui::{prelude::*, *};

const ROW_HEIGHT: f32 = 30.;

/// The icon a call's kind is drawn with.
fn tool_icon(kind: ToolKind) -> Icon {
    match kind {
        ToolKind::Read => glyph::FileText.into(),
        ToolKind::Edit => glyph::Pencil.into(),
        ToolKind::Execute => Icon::asset("icons/terminal.svg"),
        ToolKind::Search => glyph::Search.into(),
        ToolKind::Fetch => Icon::asset("icons/globe.svg"),
        ToolKind::Other => Icon::asset("icons/pulse.svg"),
    }
}

/// Adjacent calls, one under the other with no box (#1028).
fn frame() -> Div {
    div().w_full().flex().flex_col()
}

/// A row that opens and closes: a soft fill under the pointer.
fn opens(row: Div, theme: &Theme) -> Div {
    let fill = theme.element_hover;
    row.cursor_pointer().hover(move |row| row.bg(fill))
}

fn row(theme: &Theme) -> Div {
    div()
        .debug_selector(|| "chat-step".into())
        .h(px(ROW_HEIGHT))
        .flex()
        .items_center()
        .gap(px(crate::lattice::GAP))
        .px(px(crate::lattice::GAP))
        .rounded(px(crate::lattice::size::ROW_RADIUS))
        .typeset(typography::SMALL)
        .text_color(theme.text_muted)
        .min_w_0()
}

/// The glyph a row starts with, on the text's edge; the words after it line
/// up from row to row.
fn mark(glyph: Svg) -> Div {
    div()
        .w(px(crate::lattice::size::ICON))
        .flex_none()
        .child(glyph)
}

/// How a call went, at the row's end.
fn status_mark(status: StepStatus, theme: &Theme) -> AnyElement {
    let glyph = |text: &'static str, ink: Hsla| {
        div()
            .w(px(12.))
            .flex_none()
            .font_family(style::MONO)
            .typeset(typography::CODE)
            .text_color(ink)
            .child(text)
            .into_any_element()
    };
    match status {
        StepStatus::Running => style::spinner(theme).flex_none().into_any_element(),
        StepStatus::Done => glyph("✓", theme.success),
        StepStatus::Failed => glyph("✕", theme.danger),
        StepStatus::Stopped => glyph("·", theme.text_muted),
    }
}

/// Finished calls folded into one row, with a disclosure. A failure among
/// them is flagged on the fold. `toggle` makes its row the button; the open
/// steps are indented under its words.
pub(crate) fn fold(
    steps: &[Step],
    open: bool,
    theme: &Theme,
    toggle: impl FnOnce(Div) -> AnyElement,
) -> Div {
    let failed = fold_failed(steps);
    let head = opens(row(theme), theme)
        .child(mark(style::icon(
            if open {
                glyph::ChevronDown
            } else {
                glyph::ChevronRight
            },
            12.,
            theme.text_muted,
        )))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .child(fold_summary(steps)),
        )
        .child(status_mark(
            if failed {
                StepStatus::Failed
            } else {
                StepStatus::Done
            },
            theme,
        ));
    frame().child(toggle(head)).when(open, |frame| {
        frame.child(
            div()
                .flex()
                .flex_col()
                .pl(px(crate::lattice::MARGIN))
                .children(steps.iter().map(|step| step_row(step, theme))),
        )
    })
}

/// Calls shown one per row: the live one, an edit with its diff.
/// `decorate` gets each row by its index, to make an edit's row a toggle.
pub(crate) fn tools(
    steps: &[Step],
    theme: &Theme,
    mut decorate: impl FnMut(usize, Div) -> AnyElement,
) -> Div {
    let mut frame = frame();
    for (at, step) in steps.iter().enumerate() {
        let row = step_row(step, theme);
        frame = frame.child(match step.diff {
            Some(_) => decorate(at, opens(row, theme)),
            None => decorate(at, row),
        });
        if let Some(diff) = step.diff.as_ref().filter(|d| d.open) {
            // The lines are a block of code: a fill on the text's edges.
            frame = frame.child(
                div()
                    .mx(px(crate::lattice::GAP))
                    .mt(px(crate::lattice::TIGHT))
                    .py(px(crate::lattice::TIGHT))
                    .rounded(px(crate::lattice::size::ROW_RADIUS))
                    .bg(theme.surface)
                    .overflow_hidden()
                    .child(diff_lines(&diff.lines, theme)),
            );
        }
    }
    frame
}

/// One call: icon, verb, subject in monospace, its figure, and how it went.
/// An edit shows its line counts and a disclosure instead.
pub(crate) fn step_row(step: &Step, theme: &Theme) -> Div {
    let counts = step.diff.as_ref().map(|diff| {
        let (add, del) = diff.counts();
        div()
            .flex_none()
            .flex()
            .gap(px(crate::lattice::TIGHT))
            .font_family(style::MONO)
            .typeset(typography::CODE)
            .child(div().text_color(theme.success).child(format!("+{add}")))
            .child(div().text_color(theme.danger).child(format!("−{del}")))
    });
    let open = step.diff.as_ref().map(|d| d.open);
    row(theme)
        .child(mark(style::icon(
            tool_icon(step.kind),
            13.,
            theme.text_muted,
        )))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .flex()
                .gap(px(crate::lattice::TIGHT))
                .child(
                    div()
                        .flex_none()
                        .weight(typography::MEDIUM)
                        .text_color(theme.text)
                        .child(step.verb.clone()),
                )
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_family(style::MONO)
                        .child(step.subject.clone()),
                ),
        )
        .children(step.detail.clone().map(|detail| {
            div()
                .flex_none()
                .typeset(typography::SMALL)
                .text_color(theme.text_muted)
                .child(detail)
        }))
        .children(counts)
        // An open diff shows its disclosure; a closed one, how the edit went.
        .child(match open {
            Some(true) => style::icon(glyph::ChevronDown, 12., theme.text_muted).into_any_element(),
            _ => status_mark(step.status, theme),
        })
}

/// A unified diff: hunk headers, then each line with its number and sign,
/// added lines on the add wash and removed ones on the delete wash.
pub(crate) fn diff_lines(lines: &[DiffLine], theme: &Theme) -> Div {
    let line = |number: Option<u32>, sign: &'static str, text: &str, ink: Hsla, wash: Hsla| {
        div()
            .flex()
            .bg(wash)
            .child(
                div()
                    .w(px(34.))
                    .flex_none()
                    .pr(px(crate::lattice::GAP))
                    .flex()
                    .justify_end()
                    .text_color(theme.text_muted)
                    .child(number.map(|n| n.to_string()).unwrap_or_default()),
            )
            .child(
                div()
                    .w(px(14.))
                    .flex_none()
                    .text_color(ink.opacity(0.8))
                    .child(sign),
            )
            .child(
                div()
                    .min_w_0()
                    .whitespace_nowrap()
                    .overflow_hidden()
                    .text_color(ink)
                    .child(SharedString::from(text.to_owned())),
            )
    };
    let transparent = transparent_black();
    div()
        .w_full()
        .flex()
        .flex_col()
        .font_family(style::MONO)
        .typeset(typography::CODE)
        .children(lines.iter().map(|l| {
            match l {
                DiffLine::Hunk(text) => div()
                    .pl(px(crate::lattice::INSET))
                    .bg(theme.diff_hunk_bg)
                    .text_color(theme.text_muted)
                    .child(SharedString::from(text.clone())),
                DiffLine::Context(n, text) => {
                    line(Some(*n), " ", text, theme.text_muted, transparent)
                }
                DiffLine::Added(n, text) => line(
                    Some(*n),
                    "+",
                    text,
                    theme.success,
                    theme.diff_add.opacity(0.10),
                ),
                DiffLine::Removed(n, text) => line(
                    Some(*n),
                    "−",
                    text,
                    theme.danger,
                    theme.diff_del.opacity(0.10),
                ),
            }
        }))
}
