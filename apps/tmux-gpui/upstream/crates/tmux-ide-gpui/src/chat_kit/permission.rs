//! The inline permission card, the only place a permission is answered
//! (#895 decision 1). Allow and Deny carry their keys (decision 2). While the
//! machine is away the card shows the last known request with no answers
//! (decision 8).
use super::{
    model::{Answer, Permission},
    style::{self, Button},
};
use bezel_theme::Theme;
use bezel_ui::icons::glyph;
use gpui::{prelude::*, *};
use std::rc::Rc;

pub(crate) type OnClick = Rc<dyn Fn(&mut Window, &mut App)>;
pub(crate) type OnAnswer = Rc<dyn Fn(Answer, &mut Window, &mut App)>;

/// What the card's controls do; the pane builds them.
pub(crate) struct Handlers {
    pub toggle_always: OnClick,
    pub toggle_more: OnClick,
    pub answer: OnAnswer,
}

pub(crate) struct Card<'a> {
    pub permission: &'a Permission,
    /// `Some(machine)` while that machine is away: no answers.
    pub away: Option<&'a str>,
    /// No answers until the chat is live, and why (`ViewModel::answers_held`).
    pub held: Option<&'static str>,
    pub always: bool,
    pub more_open: bool,
}

#[cfg(test)]
thread_local! {
    /// The fill the last permission card's body painted, for the tests.
    pub(crate) static BODY_FILL: std::cell::Cell<Option<Hsla>> = const { std::cell::Cell::new(None) };
}

pub(crate) fn card(card: Card, handlers: Handlers, theme: &Theme) -> Div {
    #[cfg(test)]
    BODY_FILL.with(|fill| fill.set(Some(theme.terminal_bg)));
    let Card {
        permission,
        away,
        held,
        always,
        more_open,
    } = card;
    let attention = theme.warning;
    let status = match away {
        Some(_) => Some("last known".to_owned()),
        None => permission.waiting.clone(),
    };
    let top = div()
        .flex()
        .items_center()
        .gap(px(8.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(13.))
        .text_color(theme.text)
        .child(style::icon(glyph::TriangleAlert, 14., attention))
        .child(permission.title.clone())
        .children(status.map(|status| {
            div()
                .ml_auto()
                .text_size(px(11.))
                .font_weight(FontWeight::NORMAL)
                .text_color(theme.text_muted)
                .child(status)
        }));
    let body = div()
        .px(px(8.))
        .py(px(6.))
        .rounded(px(6.))
        .border_1()
        .border_color(theme.border)
        .bg(theme.terminal_bg)
        .font_family(style::MONO)
        .text_size(px(11.5))
        .text_color(theme.text_muted)
        .overflow_hidden()
        .child(permission.body.clone())
        .children(
            permission
                .context
                .clone()
                .map(|context| div().text_color(theme.text_faint).child(context)),
        );
    let answers = match away {
        Some(machine) => div()
            .debug_selector(|| "chat-permission-away".into())
            .text_size(px(12.))
            .text_color(theme.text_muted)
            .child(format!("You can answer when {machine} is back.")),
        None => match held {
            Some(held) => div()
                .debug_selector(|| "chat-permission-held".into())
                .text_size(px(12.))
                .text_color(theme.text_muted)
                .child(held),
            None => answers(permission, always, more_open, handlers, theme),
        },
    };
    div()
        .debug_selector(|| "chat-permission".into())
        .w_full()
        .flex()
        .flex_col()
        .gap(px(8.))
        .px(px(12.))
        .py(px(10.))
        .rounded(px(10.))
        .border_1()
        .border_color(attention.opacity(0.35))
        .bg(attention.opacity(0.06))
        .child(top)
        .child(body)
        .child(answers)
}

fn answers(
    permission: &Permission,
    always: bool,
    more_open: bool,
    handlers: Handlers,
    theme: &Theme,
) -> Div {
    let Handlers {
        toggle_always,
        toggle_more,
        answer,
    } = handlers;
    let check = permission.always.clone().map(|what| {
        let toggle = toggle_always.clone();
        div()
            .id("chat-permission-always")
            .debug_selector(|| "chat-permission-always".into())
            .flex()
            .items_center()
            .gap(px(6.))
            .text_size(px(12.))
            .text_color(theme.text_muted)
            .cursor_pointer()
            .on_click(move |_, window, cx| toggle(window, cx))
            .child(
                div()
                    .size(px(14.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(theme.border_strong)
                    .bg(if always {
                        theme.text
                    } else {
                        theme.surface_raised
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(always, |b| {
                        b.child(style::icon(glyph::Check, 11., theme.on_solid))
                    }),
            )
            .child("Always allow")
            .child(
                div()
                    .px(px(4.))
                    .rounded(px(4.))
                    .border_1()
                    .border_color(theme.border)
                    .bg(theme.surface_raised)
                    .font_family(style::MONO)
                    .text_size(px(11.5))
                    .child(what),
            )
            .child("in this chat")
    });
    let more = (!permission.more.is_empty()).then(|| {
        let toggle = toggle_more.clone();
        div()
            .relative()
            .child(
                style::button("chat-permission-more", Button::Ghost, "More", theme)
                    .child(style::icon(glyph::ChevronDown, 11., theme.text_muted))
                    .on_click(move |_, window, cx| toggle(window, cx)),
            )
            .children(more_open.then(|| more_menu(permission, answer.clone(), theme)))
    });
    let deny = answer.clone();
    let allow = answer;
    let allow_answer = match always {
        true => Answer::AllowAlways,
        false => Answer::Allow,
    };
    div()
        .flex()
        .items_center()
        .gap(px(8.))
        .children(check)
        .child(div().flex_1())
        .children(more)
        .child(
            style::button("chat-permission-deny", Button::Plain, "Deny", theme)
                .child(style::kbd("⌘⌫", theme.text_muted))
                .on_click(move |_, window, cx| deny(Answer::Deny, window, cx)),
        )
        .child(
            style::button("chat-permission-allow", Button::Primary, "Allow", theme)
                .child(style::kbd("⌘↩", theme.on_solid))
                .on_click(move |_, window, cx| allow(allow_answer.clone(), window, cx)),
        )
}

/// The agent's other options, under More.
fn more_menu(permission: &Permission, answer: OnAnswer, theme: &Theme) -> AnyElement {
    let rows = permission.more.iter().enumerate().map(|(at, option)| {
        let answer = answer.clone();
        let id = option.id.clone();
        div()
            .id(("chat-permission-option", at))
            .h(px(26.))
            .px(px(8.))
            .flex()
            .items_center()
            .rounded(px(5.))
            .text_size(px(12.))
            .text_color(theme.text)
            .cursor_pointer()
            .hover(|row| row.bg(theme.element_hover))
            .on_click(move |_, window, cx| answer(Answer::Option(id.clone()), window, cx))
            .child(option.label.clone())
    });
    deferred(
        anchored().snap_to_window_with_margin(px(8.)).child(
            div()
                .mt(px(26.))
                .occlude()
                .min_w(px(200.))
                .p(px(4.))
                .flex()
                .flex_col()
                .rounded(px(Theme::surface_radius()))
                .bg(theme.surface_overlay)
                .border_1()
                .border_color(theme.border_strong)
                .shadow_md()
                .children(rows),
        ),
    )
    .with_priority(1)
    .into_any_element()
}
