// Contains code adapted from crates/gui/src/view/component/status.rs (MIT, Copyright (c) 2026 clearloop). See apps/tmux-gpui/THIRD_PARTY_NOTICES.md.
//! The chat's header: its title row (mark, title, state), and the row under it
//! with the agent, the machine, the login, the context meter and the mode.
//! Below 620 px the agent, machine and login fold into one compact menu
//! (#895 decision 3).
use super::{
    mark,
    model::{Install, Turn, ViewModel},
    style,
};
use crate::tmux_snapshot::design::ink_probe;
use crate::typography::{self, Typeset as _};
use bezel_theme::Theme;
use bezel_ui::icons::{Icon, glyph};
use gpui::{prelude::*, *};

/// The title row: the chat mark, the title and what the chat is doing.
pub(crate) fn title_row(vm: &ViewModel, theme: &Theme) -> Div {
    div()
        .debug_selector(|| "chat-title-row".into())
        .h(px(crate::lattice::size::PANE_HEADER))
        .flex_none()
        .flex()
        .items_center()
        .gap(px(crate::lattice::GAP))
        .px(px(crate::lattice::INSET))
        .text_color(theme.text)
        .child(mark::chat_mark(&vm.agent, 11., theme))
        .child(
            div()
                .ml(px(crate::lattice::TIGHT))
                .min_w_0()
                .truncate()
                .typeset(typography::LABEL.medium())
                .child(vm.title()),
        )
        .children(state_mark(vm, theme))
}

/// What the title row says the chat is doing, if anything.
pub(crate) fn state_mark(vm: &ViewModel, theme: &Theme) -> Option<AnyElement> {
    let quiet = |text: &'static str| {
        div()
            .flex_none()
            .typeset(typography::SMALL)
            .text_color(theme.text_muted)
            .child(text)
            .into_any_element()
    };
    if matches!(vm.install, Install::Missing(_)) {
        return Some(quiet("· Not installed"));
    }
    if vm.permission.is_some() {
        let label = match vm.away() {
            true => "Needs input · last known",
            false => "Needs input",
        };
        return Some(style::pill(label, theme).into_any_element());
    }
    match vm.turn {
        Turn::Running => Some(
            div()
                .flex()
                .flex_none()
                .items_center()
                .gap(px(crate::lattice::SNUG))
                .typeset(typography::SMALL)
                .text_color(theme.busy)
                .children(ink_probe(|| "chat-working".into()))
                .child(style::spinner(theme))
                .child("Working")
                .into_any_element(),
        ),
        Turn::Interrupted => Some(quiet("· Interrupted")),
        Turn::Idle => None,
    }
}

/// The meta row. `compact` folds the chips into `menu`, a trigger the pane
/// makes clickable; `open` shows the menu under it.
pub(crate) fn meta_row(
    vm: &ViewModel,
    compact: bool,
    open: bool,
    trigger: impl FnOnce(Stateful<Div>) -> Stateful<Div>,
    theme: &Theme,
) -> Div {
    let row = div()
        .h(px(30.))
        .flex_none()
        .flex()
        .items_center()
        .gap(px(crate::lattice::SNUG))
        // Space keeps it apart, not lines; its chips stand on the edge the
        // text and the message box share (#1028).
        .px(px(crate::lattice::BLOCK))
        .overflow_hidden()
        .typeset(typography::SMALL)
        .text_color(theme.text_muted);
    let inked = style::on_chip(theme);
    let row = match compact {
        false => row
            .debug_selector(|| "chat-meta-full".into())
            .children(chips(vm, theme)),
        true => row.child(
            div()
                .relative()
                .debug_selector(|| "chat-meta-compact".into())
                .child(trigger(
                    style::chip(theme)
                        .id("chat-meta-menu")
                        .cursor_pointer()
                        .child(mark::agent_mark(&vm.agent, 11., inked.text_muted))
                        .child(vm.agent.name.clone())
                        .child(style::icon(glyph::ChevronDown, 11., inked.text_muted)),
                ))
                .children(open.then(|| menu(vm, theme))),
        ),
    };
    row.children(meter(vm, theme))
}

/// A machine, as in the sidebar.
const MACHINE_ICON: &str = "icons/devices.svg";
/// The machine chip with its icon and no name: narrower than any name needs,
/// so a short one gets no empty room behind it.
const MACHINE_MIN: f32 = 34.;

/// The agent, machine and login chips, in that order. The machine shows only
/// for a remote chat or with more than one machine connected.
fn chips(vm: &ViewModel, theme: &Theme) -> Vec<AnyElement> {
    let inked = style::on_chip(theme);
    let mut chips = vec![
        style::chip(theme)
            .debug_selector(|| "chat-agent".into())
            .child(mark::agent_mark(&vm.agent, 11., inked.text_muted))
            .child(vm.agent.name.clone())
            .children(ink_probe(|| "chat-chip".into()))
            .into_any_element(),
    ];
    if vm.shows_machine() {
        let name = vm.machine.name.clone();
        chips.push(
            style::chip(theme)
                .id("chat-machine")
                .debug_selector(|| "chat-machine".into())
                // The one part of the row that gives way: its name can have
                // any length, and the tooltip has it whole.
                .flex_shrink_1()
                .min_w(px(MACHINE_MIN))
                .child(style::icon(
                    Icon::asset(MACHINE_ICON),
                    12.,
                    inked.text_muted,
                ))
                .child(
                    div()
                        .debug_selector(|| "chat-machine-name".into())
                        .min_w_0()
                        .truncate()
                        .child(name.clone()),
                )
                .tooltip(move |_, cx| style::tooltip(name.clone(), cx))
                .into_any_element(),
        );
    }
    if let Some(login) = &vm.login {
        chips.push(
            style::chip(theme)
                .debug_selector(|| "chat-login".into())
                .child(style::icon(
                    Icon::asset("icons/lock.svg"),
                    12.,
                    inked.text_muted,
                ))
                .child(login.clone())
                .into_any_element(),
        );
    }
    chips
}

/// The compact menu: the same three facts, one per line.
fn menu(vm: &ViewModel, theme: &Theme) -> AnyElement {
    let line = |icon: AnyElement, label: String| {
        div()
            .h(px(crate::lattice::size::SIDEBAR_ROW))
            .px(px(crate::lattice::GAP))
            .flex()
            .items_center()
            .gap(px(crate::lattice::GAP))
            .rounded(px(Theme::inset_radius(
                Theme::surface_radius(),
                crate::lattice::TIGHT,
            )))
            .typeset(typography::LABEL)
            .text_color(theme.text)
            .child(icon)
            .child(label)
    };
    let mut body = div()
        .debug_selector(|| "chat-meta-menu-open".into())
        .min_w(px(220.))
        .p(px(crate::lattice::TIGHT))
        .flex()
        .flex_col()
        .rounded(px(Theme::surface_radius()))
        .bg(theme.surface_overlay)
        .border_1()
        .border_color(theme.border_strong)
        .shadow_md()
        .child(line(
            mark::agent_mark(&vm.agent, 13., theme.text_muted).into_any_element(),
            vm.agent.name.clone(),
        ));
    if vm.shows_machine() {
        body = body.child(line(
            style::icon(Icon::asset(MACHINE_ICON), 13., theme.text_muted).into_any_element(),
            vm.machine.name.clone(),
        ));
    }
    if let Some(login) = &vm.login {
        body = body.child(line(
            style::icon(Icon::asset("icons/lock.svg"), 13., theme.text_muted).into_any_element(),
            login.clone(),
        ));
    }
    deferred(
        anchored()
            .snap_to_window_with_margin(px(crate::lattice::GAP))
            .child(div().mt(px(crate::lattice::MARGIN)).occlude().child(body)),
    )
    .with_priority(1)
    .into_any_element()
}

/// The context meter and the mode, at the row's end.
fn meter(vm: &ViewModel, theme: &Theme) -> Option<AnyElement> {
    let usage = vm.usage?;
    let ink = match usage {
        90.. => theme.danger,
        80.. => theme.warning,
        _ => theme.text_muted,
    };
    // A sliver of a fill at a few percent, rounded inside a track that did
    // not show, read as a stray "‹" (#929 C3): the track shows, and any use
    // shows at least a dot.
    let share = f32::from(usage.min(100)) / 100.;
    Some(
        div()
            .debug_selector(|| "chat-meter".into())
            .ml_auto()
            .flex()
            .flex_none()
            .items_center()
            .gap(px(crate::lattice::SNUG))
            .whitespace_nowrap()
            .child(
                div()
                    .debug_selector(|| "chat-meter-track".into())
                    .w(px(44.))
                    .h(px(4.))
                    .rounded(px(2.))
                    .bg(theme.border)
                    .overflow_hidden()
                    .child(
                        div()
                            .debug_selector(|| "chat-meter-fill".into())
                            .h_full()
                            .w(relative(share))
                            .when(usage > 0, |fill| fill.min_w(px(4.)))
                            .rounded(px(2.))
                            .bg(ink),
                    ),
            )
            .child(format!("{usage}%"))
            .children(vm.mode.clone().map(|mode| {
                div()
                    .h(px(20.))
                    .px(px(crate::lattice::SNUG))
                    .flex()
                    .items_center()
                    .gap(px(crate::lattice::TIGHT))
                    .text_color(theme.text_muted)
                    .child(mode)
                    .child(style::icon(glyph::ChevronDown, 11., theme.text_muted))
            }))
            .into_any_element(),
    )
}
