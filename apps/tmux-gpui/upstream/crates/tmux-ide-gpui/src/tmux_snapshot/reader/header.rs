//! The reader's pane header: its name, its folder dimmed, a short "Updated
//! just now" after a reload, and the find field while it is open.
use super::{Status, find, view::ReaderPane};
use crate::tmux_snapshot::pane_panel::Host;
use crate::typography::{self, Typeset as _};
use gpui::{prelude::*, *};

pub(super) fn header(body: &Entity<ReaderPane>, host: &Host, cx: &mut App) -> Option<AnyElement> {
    let reader = body.read(cx);
    let published = reader
        .published
        .clone()
        .filter(|r| r.status != Status::Unavailable)?;
    let palette = crate::tmux_snapshot::design::palette(host.theme);
    let ink = crate::tmux_snapshot::pane_chrome::header_ink(host.theme);
    let updated = reader
        .updated_at
        .is_some_and(|at| at.elapsed() < super::view::UPDATED_FOR);
    let state = match published.status {
        Status::Missing => Some("Removed"),
        Status::TooLarge(_) => Some("Too large"),
        _ => updated.then_some("Updated just now"),
    };
    let mut row = div()
        .flex()
        .items_center()
        .gap(px(crate::lattice::GAP))
        .flex_1()
        .min_w_0()
        .child(
            div()
                .flex()
                .items_baseline()
                .min_w(px(80.))
                .flex_shrink_0()
                .max_w(px(360.))
                .overflow_hidden()
                .child(div().min_w_0().truncate().child(published.name.clone()))
                .when(!published.folder.is_empty(), |d| {
                    d.child(
                        div()
                            .flex_none()
                            .text_color(ink.muted)
                            .weight(typography::REGULAR)
                            .child(format!(" · {}", published.folder)),
                    )
                }),
        )
        .children(state.map(|s| {
            div()
                .flex_none()
                .text_color(palette.text_faint)
                .weight(typography::REGULAR)
                .child(s)
        }));
    if let Some(find) = &reader.find {
        let count = find::count_label(find.current, find.matches.len());
        let input = find.input.clone();
        let step = |name: &'static str, icon: &'static str, forward: bool| {
            let body = body.clone();
            div()
                .id(name)
                .flex_none()
                .size(px(18.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .cursor_pointer()
                .hover(|d| d.bg(palette.element_hover))
                .child(svg().path(icon).size(px(12.)).text_color(ink.muted))
                .on_click(move |_, _, cx| {
                    body.update(cx, |body, cx| body.find_step(forward, cx));
                })
        };
        let (keys, focus) = (body.clone(), host.focus.clone());
        row = row.child(div().flex_1()).child(
            div()
                .id("reader-find")
                .flex_shrink(1.)
                .min_w(px(140.))
                .w(px(300.))
                .h(px(24.))
                .px(px(crate::lattice::GAP))
                .gap(px(crate::lattice::TIGHT))
                .flex()
                .items_center()
                .rounded_full()
                .border_1()
                .border_color(palette.accent)
                .bg(palette.input_bg)
                .weight(typography::REGULAR)
                .on_key_down(move |event: &KeyDownEvent, window, cx| {
                    let key = event.keystroke.key.as_str();
                    let composing = keys
                        .read(cx)
                        .find
                        .as_ref()
                        .is_some_and(|f| f.input.read(cx).is_composing());
                    if composing {
                        return;
                    }
                    match key {
                        "escape" => keys.update(cx, |body, cx| body.close_find(&focus, window, cx)),
                        "enter" => {
                            let forward = !event.keystroke.modifiers.shift;
                            keys.update(cx, |body, cx| body.find_step(forward, cx));
                        }
                        _ => return,
                    }
                    cx.stop_propagation();
                })
                .child(
                    svg()
                        .path("icons/search.svg")
                        .size(px(12.))
                        .flex_none()
                        .text_color(ink.muted),
                )
                .child(div().flex_1().min_w_0().child(input))
                .child(
                    div()
                        .flex_none()
                        .typeset(typography::SMALL)
                        .text_color(palette.text_faint)
                        .child(count),
                )
                .child(step("reader-find-previous", "icons/chevron-up.svg", false))
                .child(step("reader-find-next", "icons/chevron-down.svg", true)),
        );
    }
    Some(row.into_any_element())
}
