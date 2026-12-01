//! A chat's glyph: the agent's own mark with a small chat badge at its
//! corner. An agent in a terminal pane keeps the bare mark (#895 decision 6).
use super::{model::Agent, style};
use bezel_theme::Theme;
use gpui::{prelude::*, *};

/// The agent's bare mark, as the sidebar draws a terminal agent.
pub(crate) fn agent_mark(agent: &Agent, size: f32, ink: Hsla) -> Svg {
    let path = crate::icons::AgentIcon::from_identity(agent.harness()).path();
    svg().path(path).size(px(size)).flex_none().text_color(ink)
}

/// The agent's mark with the chat badge: how a chat pane shows everywhere.
pub(crate) fn chat_mark(agent: &Agent, size: f32, theme: &Theme) -> Div {
    div()
        .relative()
        .flex_none()
        .size(px(size))
        .child(agent_mark(agent, size, theme.text_muted))
        .child(chat_badge(size, theme))
}

/// The chat badge alone, at the corner of a mark `size` points wide that sits
/// in a `relative` box: Home's chips and the sidebar's tiles draw their own
/// mark and lay this badge over it (#896), so every chat wears the same one.
pub(crate) fn chat_badge(size: f32, theme: &Theme) -> Div {
    let badge = (size * 0.8).max(9.);
    div()
        .absolute()
        .right(px(-badge * 0.55))
        .bottom(px(-badge * 0.55))
        .size(px(badge))
        .rounded_full()
        .bg(theme.terminal_bg)
        .border_1()
        .border_color(theme.border_strong)
        .flex()
        .items_center()
        .justify_center()
        .child(style::icon(
            bezel_ui::icons::glyph::MessagesCircle,
            badge * 0.65,
            theme.text,
        ))
}
