//! The pane when the chat's adapter isn't on its machine (#895 decision 10):
//! what was looked for, `tmux-ide doctor --agents`, a docs link, Open agent
//! setup and Check again. Nothing installs from here; the later Install button
//! lives in agent setup.
use super::{
    mark,
    model::{Missing, Presence, ViewModel},
    permission::OnClick,
    style::{self, Button},
};
use bezel_theme::Theme;
use bezel_ui::icons::{Icon, glyph};
use gpui::{prelude::*, *};

pub(crate) struct Handlers {
    pub docs: OnClick,
    pub setup: OnClick,
    pub check: OnClick,
    pub copy: OnClick,
}

pub(crate) fn body(vm: &ViewModel, missing: &Missing, on: Handlers, theme: &Theme) -> Div {
    let agent = &vm.agent.name;
    let machine = &vm.machine.name;
    let found = missing
        .agents
        .iter()
        .enumerate()
        .map(|(at, (agent, presence))| {
            let (label, ink) = match presence {
                Presence::Found => ("Found".to_owned(), theme.success),
                Presence::NotFound(where_) => (where_.clone(), theme.text_muted),
            };
            div()
                .h(px(30.))
                .px(px(crate::lattice::INSET))
                .flex()
                .items_center()
                .gap(px(crate::lattice::GAP))
                .text_color(theme.text_muted)
                .when(at > 0, |row| row.border_t_1().border_color(theme.border))
                .child(mark::agent_mark(agent, 12., theme.text_muted))
                .child(agent.name.clone())
                .child(
                    div()
                        .ml_auto()
                        .text_size(px(11.))
                        .text_color(ink)
                        .child(label),
                )
        });
    let Handlers {
        docs,
        setup,
        check,
        copy,
    } = on;
    div()
        .debug_selector(|| "chat-not-installed".into())
        .flex_1()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(crate::lattice::INSET))
        .px(px(crate::lattice::MARGIN))
        .pt(px(crate::lattice::MARGIN))
        .pb(px(crate::lattice::MARGIN))
        .text_size(px(13.))
        .child(
            div()
                .size(px(44.))
                .rounded(px(11.))
                .border_1()
                .border_color(theme.border_strong)
                .bg(theme.surface)
                .flex()
                .items_center()
                .justify_center()
                .child(style::icon(glyph::Box, 20., theme.text_muted)),
        )
        .child(
            div()
                .mt(px(crate::lattice::TIGHT))
                .text_size(px(16.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(theme.text)
                .child(format!("{agent} isn't installed on {machine}")),
        )
        .child(
            div()
                .max_w(px(380.))
                .text_center()
                .line_height(px(19.))
                .text_color(theme.text_muted)
                .child(format!(
                    "tmux-ide looked for a {agent} chat adapter on {machine} and didn't find one. \
                     It never installs agents when it connects. Open agent setup to install \
                     {agent} on {machine}, then check again."
                )),
        )
        .child(
            div()
                .w_full()
                .max_w(px(400.))
                .flex()
                .flex_col()
                .rounded(px(crate::lattice::size::ROW_RADIUS))
                .border_1()
                .border_color(theme.border)
                .text_size(px(12.))
                .children(found),
        )
        .child(
            div()
                .w_full()
                .max_w(px(400.))
                .flex()
                .items_center()
                .gap(px(crate::lattice::GAP))
                .px(px(crate::lattice::INSET))
                .py(px(crate::lattice::GAP))
                .rounded(px(crate::lattice::size::ROW_RADIUS))
                .border_1()
                .border_color(theme.border)
                .bg(theme.surface)
                .font_family(style::MONO)
                .text_size(px(12.))
                .text_color(theme.text_muted)
                .child(
                    div()
                        .text_color(theme.text_faint)
                        .child(format!("{machine} $")),
                )
                .child(missing.command.clone())
                .child(
                    div()
                        .id("chat-copy-command")
                        .ml_auto()
                        .cursor_pointer()
                        .on_click(move |_, window, cx| copy(window, cx))
                        .child(style::icon(glyph::Copy, 13., theme.text_muted)),
                ),
        )
        .child(
            div()
                .mt(px(crate::lattice::TIGHT))
                .flex()
                .gap(px(crate::lattice::GAP))
                .child(
                    style::icon_button(
                        "chat-setup-guide",
                        Button::Ghost,
                        glyph::BookOpen,
                        "Setup guide",
                        theme,
                    )
                    .on_click(move |_, window, cx| docs(window, cx)),
                )
                .child(
                    style::icon_button(
                        "chat-open-setup",
                        Button::Plain,
                        Icon::asset("icons/settings.svg"),
                        "Open agent setup",
                        theme,
                    )
                    .on_click(move |_, window, cx| setup(window, cx)),
                )
                .child(
                    style::icon_button(
                        "chat-check-again",
                        Button::Primary,
                        glyph::RefreshCw,
                        "Check again",
                        theme,
                    )
                    .debug_selector(|| "chat-check-again".into())
                    .on_click(move |_, window, cx| check(window, cx)),
                ),
        )
}
