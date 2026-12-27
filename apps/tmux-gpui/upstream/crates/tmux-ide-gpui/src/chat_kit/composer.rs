// Contains code adapted from crates/gui/src/view/component/composer.rs (MIT, Copyright (c) 2026 clearloop). See apps/tmux-gpui/THIRD_PARTY_NOTICES.md.
//! The composer: the field, the pictures waiting to go with the message, and
//! the main button, which is Send, Stop or Resume (#895 decisions 7 and 9).
use super::style::Look;
use super::{
    model::Primary,
    permission::OnClick,
    style::{self, Button},
};
use crate::tmux_snapshot::design::ink_probe;
use bezel_theme::Theme;
use bezel_ui::{icons::glyph, input::TextField};
use gpui::{prelude::*, *};
use std::{path::PathBuf, rc::Rc, sync::Arc};

const THUMB: f32 = 44.;
const REMOVE: f32 = 14.;
const IMAGE_EXTENSIONS: [&str; 6] = ["png", "jpg", "jpeg", "gif", "webp", "heic"];

/// A picture waiting to go with the next message.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Attachment {
    Bytes(Arc<Image>),
    File(PathBuf),
}

/// The pictures on the clipboard, ahead of the field, which would paste only
/// the text beside them: a file copied in Finder is its name. Empty when the
/// clipboard holds no picture, so the field pastes as usual.
pub(crate) fn pictures(item: &ClipboardItem) -> Vec<Attachment> {
    let mut found = Vec::new();
    for entry in item.entries() {
        match entry {
            ClipboardEntry::Image(image) => found.push(Attachment::Bytes(Arc::new(image.clone()))),
            ClipboardEntry::ExternalPaths(paths) => found.extend(
                paths
                    .paths()
                    .iter()
                    .filter(|path| is_image(path))
                    .cloned()
                    .map(Attachment::File),
            ),
            _ => {}
        }
    }
    found
}

fn is_image(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| IMAGE_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

/// Whether the composer takes pictures: the attach button, the paste and
/// drop hint, and image pastes. Off for 2.9.30, because nothing sends a
/// chat's pictures yet (owner decision, 3 Dec: "yes lets first get this
/// release out and then ship it after that, its also still an alpa"). The
/// chat-images cards after #900 turn it back on; #900 itself only uploads
/// terminal pastes and drops.
pub(crate) const IMAGE_INPUT: bool = false;

/// Takes the attachment at an index back off.
pub(crate) type OnRemove = Rc<dyn Fn(usize, &mut Window, &mut App)>;

pub(crate) struct Handlers {
    pub primary: OnClick,
    pub attach: OnClick,
    pub remove: OnRemove,
}

pub(crate) struct Composer<'a> {
    pub field: &'a Entity<TextField>,
    /// What an empty field says. Drawn here in the quiet text: the field's
    /// own is in the icons' grey, too faint for words.
    pub placeholder: Option<String>,
    pub attachments: &'a [Attachment],
    pub primary: Primary,
    pub hint: String,
    /// The hint is news the user must see (a message was not sent): it
    /// stays at every width (#929 review item 2).
    pub notice: bool,
    /// The machine is away: the field is dimmed and nothing sends.
    pub off: bool,
    /// The field holds the keyboard: a ring under Increase Contrast.
    pub focused: bool,
    /// The pane is under 440 px: the buttons keep only their icon and the
    /// hint goes (#929 C2).
    pub narrow: bool,
}

pub(crate) fn view(composer: Composer, on: Handlers, theme: &Look) -> Div {
    let Composer {
        field,
        placeholder,
        attachments,
        primary,
        hint,
        notice,
        off,
        focused,
        narrow,
    } = composer;
    let Handlers {
        primary: press,
        attach,
        remove,
    } = on;
    let row = div().flex().items_center().gap(px(crate::lattice::TIGHT));
    let row = match IMAGE_INPUT {
        false => row,
        true => row.child(
            div()
                .id("chat-attach")
                .debug_selector(|| "chat-attach".into())
                .size(px(crate::lattice::size::ICON_BUTTON))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(crate::lattice::size::PILL))
                .cursor_pointer()
                .hover(|b| b.bg(theme.element_hover))
                .on_click(move |_, window, cx| attach(window, cx))
                .child(style::icon(glyph::Image, 14., theme.text_muted)),
        ),
    };
    // The hint is secondary: it shortens, with its full text in a tooltip,
    // and goes when the pane is narrow, before the button gives up its
    // label, or when there is none. A notice stays at every width.
    let row = row
        .child(match (narrow || hint.is_empty()) && !notice {
            true => div().flex_1().into_any_element(),
            false => {
                let full = SharedString::from(hint);
                let tip = full.clone();
                div()
                    .id("chat-hint")
                    .debug_selector(|| "chat-hint".into())
                    .when(IMAGE_INPUT, |hint| hint.ml(px(crate::lattice::TIGHT)))
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(11.))
                    .text_color(if notice {
                        theme.warning
                    } else {
                        theme.text_muted
                    })
                    .tooltip(move |_, cx| style::tooltip(tip.clone(), cx))
                    .children(ink_probe(|| "chat-hint".into()))
                    .child(full)
                    .into_any_element()
            }
        })
        .child(primary_button(primary, press, narrow, theme));
    div()
        .flex_none()
        .px(px(crate::lattice::BLOCK))
        .pb(px(crate::lattice::BLOCK))
        .child(
            div()
                .debug_selector(|| "chat-composer".into())
                .flex()
                .flex_col()
                .gap(px(crate::lattice::GAP))
                .pl(px(crate::lattice::INSET))
                .pr(px(crate::lattice::GAP))
                .py(px(crate::lattice::GAP))
                .rounded(px(crate::lattice::size::CARD_RADIUS))
                .bg(theme.surface)
                // As in the dialogs, the caret alone shows focus; Increase
                // Contrast adds an outline, and the ring on focus. The width
                // is always there, so neither moves the text.
                .border_1()
                .border_color(edge(focused, theme))
                .when(off, |c| c.opacity(0.55))
                .children(tray(attachments, remove, theme))
                .child(words(field, placeholder, theme))
                .child(row),
        )
}

/// The message's size and line height. The field and its placeholder share
/// them, so the box keeps its height at the first letter.
pub(super) fn field_text() -> bezel_theme::Metrics {
    bezel_theme::TextStyle::Body.into()
}

/// The field, over what it says while it is empty. Those words are in the
/// flow then, so they wrap as the field's own would.
fn words(field: &Entity<TextField>, placeholder: Option<String>, theme: &Look) -> Div {
    let text = field_text();
    let words = div()
        .relative()
        .text_size(px(text.size()))
        .line_height(px(text.line_height()));
    match placeholder {
        None => words.child(field.clone()),
        Some(placeholder) => words
            // The empty field is one line high; the words can wrap to more,
            // and a click on any of them types in the field.
            .cursor_text()
            .on_mouse_down(MouseButton::Left, {
                let field = field.clone();
                move |_, window, cx| {
                    field.focus_handle(cx).focus(window, cx);
                    // Or the pane under it takes the focus.
                    window.prevent_default();
                }
            })
            .child(
                div()
                    .debug_selector(|| "chat-placeholder".into())
                    .text_color(theme.text_muted)
                    .children(ink_probe(|| "chat-placeholder".into()))
                    .child(placeholder),
            )
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full()
                    .child(field.clone()),
            ),
    }
}

/// The message box's edge.
pub(crate) fn edge(focused: bool, theme: &Look) -> Hsla {
    match (theme.high, focused) {
        (false, _) => transparent_black(),
        (true, false) => theme.border_strong,
        (true, true) => theme.ring,
    }
}

/// The main button, as #895 decisions 7 and 9 pick it.
fn primary_button(primary: Primary, press: OnClick, narrow: bool, theme: &Look) -> AnyElement {
    match primary {
        Primary::Stop if narrow => style::icon_only(
            "chat-stop",
            Button::Plain,
            |ink| {
                div()
                    .size(px(9.))
                    .rounded(px(2.))
                    .bg(ink)
                    .into_any_element()
            },
            "Stop (esc)",
            theme,
        )
        .debug_selector(|| "chat-primary-stop".into())
        .size(px(crate::lattice::size::ICON_BUTTON))
        .bg(theme.surface_raised)
        .on_click(move |_, window, cx| press(window, cx))
        .into_any_element(),
        Primary::Resume if narrow => style::icon_only(
            "chat-resume",
            Button::Primary,
            |ink| style::icon(glyph::RefreshCw, 13., ink).into_any_element(),
            "Resume",
            theme,
        )
        .debug_selector(|| "chat-primary-resume".into())
        .size(px(crate::lattice::size::ICON_BUTTON))
        .on_click(move |_, window, cx| press(window, cx))
        .into_any_element(),
        Primary::Stop => theme
            .outlined(div())
            .id("chat-stop")
            .debug_selector(|| "chat-primary-stop".into())
            .flex_none()
            .h(px(crate::lattice::size::ICON_BUTTON))
            .px(px(crate::lattice::INSET))
            .flex()
            .items_center()
            .gap(px(crate::lattice::SNUG))
            .rounded(px(crate::lattice::size::PILL))
            .bg(theme.surface_raised)
            .text_size(px(12.))
            .text_color(theme.text)
            .cursor_pointer()
            .on_click(move |_, window, cx| press(window, cx))
            .child(div().size(px(9.)).rounded(px(2.)).bg(theme.text))
            .child("Stop")
            .child(style::kbd("esc", theme.text_muted))
            .into_any_element(),
        Primary::Resume => style::icon_button(
            "chat-resume",
            Button::Primary,
            glyph::RefreshCw,
            "Resume",
            theme,
        )
        .debug_selector(|| "chat-primary-resume".into())
        .h(px(crate::lattice::size::ICON_BUTTON))
        .on_click(move |_, window, cx| press(window, cx))
        .into_any_element(),
        Primary::Send { ready } => div()
            .id("chat-send")
            .debug_selector(move || {
                match ready {
                    true => "chat-primary-send-ready",
                    false => "chat-primary-send",
                }
                .into()
            })
            .size(px(crate::lattice::size::ICON_BUTTON))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(crate::lattice::size::PILL))
            .bg(if ready {
                theme.solid
            } else {
                theme.surface_raised
            })
            .when(ready, |b| {
                b.cursor_pointer()
                    .on_click(move |_, window, cx| press(window, cx))
            })
            .child(style::icon(
                glyph::ArrowUp,
                14.,
                if ready {
                    theme.on_solid
                } else {
                    theme.text_muted
                },
            ))
            .into_any_element(),
    }
}

/// The pictures waiting to go, each with a way to take it back off.
fn tray(attachments: &[Attachment], remove: OnRemove, theme: &Theme) -> Option<Div> {
    if attachments.is_empty() {
        return None;
    }
    let thumbs = attachments.iter().enumerate().map(|(at, attachment)| {
        let remove = remove.clone();
        let picture = match attachment {
            Attachment::Bytes(image) => img(image.clone()),
            Attachment::File(path) => img(path.clone()),
        };
        div()
            .relative()
            .size(px(THUMB))
            .child(
                div()
                    .size_full()
                    .rounded(px(6.))
                    .overflow_hidden()
                    .border_1()
                    .border_color(theme.border_strong)
                    .child(picture.size_full().object_fit(ObjectFit::Cover)),
            )
            .child(
                div()
                    .id(("chat-attachment-remove", at))
                    .absolute()
                    .top(px(-REMOVE / 2.))
                    .right(px(-REMOVE / 2.))
                    .size(px(REMOVE))
                    .rounded_full()
                    .bg(theme.surface_raised)
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .on_click(move |_, window, cx| remove(at, window, cx))
                    .child(style::icon(glyph::X, 9., theme.text)),
            )
    });
    Some(
        div()
            .pt(px(REMOVE / 2.))
            .pr(px(REMOVE / 2.))
            .flex()
            .flex_wrap()
            .gap(px(crate::lattice::GAP))
            .children(thumbs),
    )
}
