// Contains code adapted from crates/gui/src/view/kit/bubble.rs (MIT, Copyright (c) 2026 clearloop). See apps/tmux-gpui/THIRD_PARTY_NOTICES.md.
//! One transcript row per item. Each row is its own entity, drawn through
//! `cached_isolated` by the pane's list, so a streaming token renders the
//! row it lands in and no other (#865 top risk 1).
use super::{
    model::{ImageRef, Item},
    steps, style,
};
use crate::tmux_snapshot::design::ink_probe;
use crate::typography::{self, Typeset as _};
use bezel_markdown::{
    Affinity, BlockLayouts, Cursor, Doc, Editing, Part, Selection,
    render::selectable::{self, Pointer},
};
use bezel_theme::Theme;
use gpui::{prelude::*, *};
use std::{cell::Cell, rc::Rc, time::Duration};

/// The bubble's widest measure.
const BUBBLE_MAX: f32 = 440.;
/// A caret blink: lit for half of this, dark for half.
const BLINK: Duration = Duration::from_millis(1000);

pub(crate) struct Row {
    item: Item,
    /// The pane that lists this row, told when the row's height changes.
    pane: EntityId,
    /// Whether surfaces have outlines: with Increase Contrast.
    outlined: bool,
    /// The height this row laid out at, last paint. The pane gives the row
    /// this definite height in its list, which a cached view needs.
    height: Rc<Cell<Option<Pixels>>>,
    /// The assistant's Markdown, parsed once per change of the text.
    doc: Option<Rc<Doc>>,
    layouts: BlockLayouts,
    selection: Option<Selection>,
    dragging: bool,
    /// A fold of steps, opened.
    open: bool,
    /// When the caret started blinking.
    epoch: Option<std::time::Instant>,
    /// How many times this row rendered: the render-count tests read it.
    pub(crate) renders: usize,
}

impl Row {
    pub(crate) fn new(item: Item, pane: EntityId, outlined: bool) -> Self {
        let mut row = Self {
            item,
            pane,
            outlined,
            height: Rc::default(),
            doc: None,
            layouts: BlockLayouts::default(),
            selection: None,
            dragging: false,
            open: false,
            epoch: None,
            renders: 0,
        };
        row.parse();
        row
    }

    pub(crate) fn item(&self) -> &Item {
        &self.item
    }

    pub(crate) fn height(&self) -> Rc<Cell<Option<Pixels>>> {
        self.height.clone()
    }

    /// Whether its surfaces have outlines; renders only when that changed.
    pub(crate) fn set_outlined(&mut self, outlined: bool, cx: &mut Context<Self>) {
        if std::mem::replace(&mut self.outlined, outlined) != outlined {
            cx.notify();
        }
    }

    /// Takes the store's item for this row; renders only when it changed.
    pub(crate) fn set_item(&mut self, item: Item, cx: &mut Context<Self>) {
        if self.item == item {
            return;
        }
        let text_changed = !matches!(
            (&self.item, &item),
            (Item::Assistant { markdown: a, .. }, Item::Assistant { markdown: b, .. }) if a == b
        );
        self.item = item;
        if text_changed {
            self.parse();
        }
        cx.notify();
    }

    /// Appends a streamed token to an assistant row.
    pub(crate) fn append(&mut self, text: &str, cx: &mut Context<Self>) {
        let Item::Assistant { markdown, .. } = &mut self.item else {
            return;
        };
        markdown.push_str(text);
        self.parse();
        cx.notify();
    }

    /// Opens or closes an edit's diff. The store's next item for this row
    /// sets it again.
    fn toggle_diff(&mut self, at: usize, cx: &mut Context<Self>) {
        if let Item::Tools { steps } = &mut self.item
            && let Some(diff) = steps.get_mut(at).and_then(|s| s.diff.as_mut())
        {
            diff.open = !diff.open;
            cx.notify();
        }
    }

    fn parse(&mut self) {
        self.doc = match &self.item {
            Item::Assistant { markdown, .. } => Some(Rc::new(bezel_markdown::parse(markdown))),
            _ => None,
        };
    }

    fn pointer(&mut self, pointer: Pointer, cx: &mut Context<Self>) {
        match pointer {
            Pointer::Down(at, unit) => {
                let range = match (&self.doc, unit) {
                    (Some(doc), unit) if unit != bezel_ui::input::Granularity::Char => {
                        at.span(unit, doc)
                    }
                    _ => at..at,
                };
                self.selection = Some(Selection::new(range.start, range.end));
                self.dragging = true;
            }
            Pointer::Move(at) => {
                if let Some(selection) = self.selection {
                    self.selection = Some(selection.extend_to(at));
                }
            }
            Pointer::Up => self.dragging = false,
        }
        cx.notify();
    }

    fn assistant(
        &mut self,
        streaming: bool,
        theme: &Theme,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(doc) = self.doc.clone() else {
            return div().into_any_element();
        };
        let id = SharedString::from(format!("chat-assistant:{}", cx.entity_id()));
        let body = selectable::render_with(
            id,
            &doc,
            &self.layouts,
            self.selection,
            self.dragging,
            Editing {
                layouts: Some(&self.layouts),
                ..Editing::default()
            },
            window,
            cx,
            |row: &mut Row, pointer, cx| row.pointer(pointer, cx),
        );
        let caret = match streaming {
            true => {
                let lit = self.caret_lit(cx);
                Some(caret(&doc, &self.layouts, lit, theme))
            }
            false => {
                self.epoch = None;
                None
            }
        };
        div()
            .relative()
            .w_full()
            .text_color(theme.text)
            .child(body)
            .children(caret)
            .child(regrow(&doc, &self.layouts, cx.entity_id()))
            .into_any_element()
    }
}

/// The Markdown column lays out at the block heights it measured last frame.
/// A token that adds a line is measured as it paints; this asks the row for
/// one more frame then, so the row grows to it. A token that adds no line
/// asks for nothing.
fn regrow(doc: &Doc, layouts: &BlockLayouts, row: EntityId) -> AnyElement {
    let last = doc.blocks.len().checked_sub(1);
    let layouts = layouts.clone();
    canvas(
        |_, _, _| (),
        move |bounds, _, _, cx| {
            let Some(block) = last.and_then(|last| layouts.block_bounds(last)) else {
                return;
            };
            if (block.bottom() - bounds.bottom()).abs() > px(0.5) {
                cx.notify(row);
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
    .into_any_element()
}

impl Row {
    /// The caret blinks at 1 Hz through a motion lease on this row alone;
    /// Reduce motion keeps it lit and schedules nothing.
    fn caret_lit(&mut self, cx: &mut Context<Self>) -> bool {
        if cx.reduce_motion() {
            return true;
        }
        bezel_motion::Painter::of(cx).lease(2., BLINK, cx);
        let now = cx.background_executor().now();
        let epoch = *self.epoch.get_or_insert(now);
        caret_lit(now.saturating_duration_since(epoch), BLINK)
    }
}

/// The streaming caret, painted just after the last character the markdown
/// laid out this frame.
fn caret(doc: &Doc, layouts: &BlockLayouts, lit: bool, theme: &Theme) -> AnyElement {
    let end = doc
        .blocks
        .len()
        .checked_sub(1)
        .map(|last| Cursor::new(last, Part::Body, 0).end(doc));
    let layouts = layouts.clone();
    let ink = theme.text;
    canvas(
        |_, _, _| (),
        move |_, _, window, _| {
            let Some((at, height)) = end.and_then(|end| layouts.position(end, Affinity::Upstream))
            else {
                return;
            };
            if lit {
                let bounds = Bounds::new(
                    point(at.x + px(2.), at.y + height * 0.15),
                    size(px(7.), height * 0.75),
                );
                window.paint_quad(fill(bounds, ink));
            }
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// Whether the caret is lit `since` some fixed moment.
pub(crate) fn caret_lit(since: Duration, period: Duration) -> bool {
    let period = period.as_millis().max(1);
    since.as_millis() % period < period / 2
}

impl Render for Row {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.renders += 1;
        let mut theme = style::theme(cx);
        theme.high = self.outlined;
        let body = match self.item.clone() {
            Item::User { text, images } => {
                let fill = crate::tmux_snapshot::design::bubble(&theme);
                bubble(fill, &theme.on(fill))
                    .when(!images.is_empty(), |b| b.child(thumbs(&images, &theme)))
                    .child(text)
                    .into_any_element()
            }
            Item::Assistant { streaming, .. } => self.assistant(streaming, &theme, window, cx),
            Item::Steps { steps } => {
                let open = self.open;
                steps::fold(&steps, open, &theme, |head| {
                    head.id(SharedString::from(format!("chat-fold:{}", cx.entity_id())))
                        .on_click(cx.listener(|row, _, _, cx| {
                            row.open = !row.open;
                            cx.notify();
                        }))
                        .into_any_element()
                })
                .into_any_element()
            }
            Item::Tools { steps } => {
                let entity = cx.entity_id();
                steps::tools(&steps, &theme, |at, row| match steps[at].diff.is_some() {
                    true => row
                        .id(SharedString::from(format!("chat-edit:{entity}:{at}")))
                        .on_click(cx.listener(move |row, _, _, cx| row.toggle_diff(at, cx)))
                        .into_any_element(),
                    false => row.into_any_element(),
                })
                .into_any_element()
            }
            Item::Notice(notice) => notice_line(notice.text(), &theme).into_any_element(),
        };
        let step = matches!(self.item, Item::Steps { .. } | Item::Tools { .. });
        let (height, pane) = (self.height.clone(), self.pane);
        // The list gives a cached row the height it last measured, and the
        // root fills it. The content sits in its own box, which keeps its
        // natural height, so a row that grew is measured as grown.
        let content = div()
            .relative()
            .w_full()
            .flex_none()
            .flex()
            .flex_col()
            // A step's row has the other half of `BLOCK` inside it, so its
            // words start on the text's edge and its hover fill stands out.
            .map(|content| match step {
                true => content.px(px(crate::lattice::GAP)),
                false => content.px(px(crate::lattice::BLOCK)),
            })
            .pb(px(crate::lattice::INSET))
            .child(body)
            .child(
                canvas(
                    move |bounds, _, cx| {
                        if height.get() != Some(bounds.size.height) {
                            height.set(Some(bounds.size.height));
                            cx.notify(pane);
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            );
        div().w_full().flex().flex_col().child(content)
    }
}

/// The bubble a person's words sit in, on the right of the column. Its fill
/// alone sets it apart; Increase Contrast adds an outline.
pub(crate) fn bubble(fill: Hsla, look: &style::Look) -> Div {
    look.outlined(div())
        .debug_selector(|| "chat-bubble".into())
        .children(ink_probe(|| "chat-bubble".into()))
        .self_end()
        .max_w(px(BUBBLE_MAX))
        .px(px(crate::lattice::INSET))
        .py(px(crate::lattice::GAP))
        .rounded(px(Theme::bubble_radius()))
        .bg(fill)
        .typeset(typography::TEXT)
        .text_color(look.text)
}

/// The pictures sent with a message, as small tiles. A picture the store
/// has a file for is drawn; one it doesn't shows its name.
pub(crate) fn thumbs(images: &[ImageRef], theme: &Theme) -> Div {
    div()
        .flex()
        .gap(px(crate::lattice::SNUG))
        .mb(px(crate::lattice::GAP))
        .children(images.iter().map(|image| thumb(image, theme)))
}

pub(crate) fn thumb(image: &ImageRef, theme: &Theme) -> AnyElement {
    let tile = div()
        .relative()
        .w(px(64.))
        .h(px(44.))
        .rounded(px(6.))
        .border_1()
        .border_color(theme.border_strong)
        .overflow_hidden()
        .bg(theme.surface);
    match &image.path {
        Some(path) => tile
            .child(img(path.clone()).size_full().object_fit(ObjectFit::Cover))
            .into_any_element(),
        None => tile
            .child(
                div()
                    .absolute()
                    .left(px(4.))
                    .right(px(4.))
                    .bottom(px(3.))
                    .truncate()
                    .typeset(typography::SMALL)
                    .text_color(theme.text_muted)
                    .child(image.name.clone()),
            )
            .into_any_element(),
    }
}

/// A notice across the transcript: "Daemon restarted", "Chat resumed".
/// It carries no button (#895 decision 9).
pub(crate) fn notice_line(text: &str, theme: &Theme) -> Div {
    let rule = || div().flex_1().h(px(1.)).bg(theme.border);
    div()
        .w_full()
        .flex()
        .items_center()
        .gap(px(crate::lattice::GAP))
        .typeset(typography::SMALL)
        .text_color(theme.text_muted)
        .child(rule())
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(crate::lattice::SNUG))
                .child(style::icon(
                    bezel_ui::icons::glyph::RefreshCw,
                    12.,
                    theme.text_muted,
                ))
                .child(SharedString::from(text.to_owned())),
        )
        .child(rule())
}
