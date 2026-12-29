use super::*;
use crate::terminal_painter::{
    FrameView, Highlight, Layer, Part, PlacedImages, Span, TerminalPainter,
};
use gpui::*;
impl Layout {
    #[allow(clippy::too_many_arguments)]
    pub fn paint(
        &self,
        sources: &[Region],
        painter: &mut TerminalPainter,
        frame: FrameView<'_>,
        bounds: Bounds<Pixels>,
        font: &Font,
        highlights: &[Highlight],
        images: Option<PlacedImages<'_>>,
        window: &mut Window,
        cx: &mut App,
    ) -> bool {
        let mut ok = true;
        // The page's shade shows under the cells' default background.
        painter.set_card_backed(true);
        for source in sources {
            let Some(target) = self.regions.iter().find(|r| r.id == source.id) else {
                continue;
            };
            let area: Vec<_> = (source.top..source.top + source.height)
                .map(|row| Span {
                    row,
                    columns: source.left..source.left + source.width,
                })
                .collect();
            let mut clip = self.content(target);
            clip.origin += bounds.origin;
            let origin = bounds.origin + self.origin(target)
                - point(
                    px(f32::from(source.left) * self.width),
                    px(f32::from(source.top) * self.height),
                );
            window.with_content_mask(
                Some(ContentMask {
                    bounds: clip.intersect(&bounds),
                    ..Default::default()
                }),
                |window| {
                    for layer in Layer::ALL {
                        ok &= painter.paint_view(
                            frame,
                            origin,
                            None,
                            self.width,
                            font,
                            highlights,
                            &[],
                            Some(Part { area: &area, layer }),
                            images,
                            window,
                            cx,
                        );
                    }
                },
            );
        }
        painter.set_card_backed(false);
        ok
    }
}
/// The lines one terminal canvas paints between its panes: the layout,
/// reflowed to a divider preview while one is active.
pub(in crate::tmux_snapshot) struct CardSurfaces {
    layout: Layout,
    line: Hsla,
    outline: bool,
}
impl CardSurfaces {
    pub fn paint(&self, bounds: Bounds<Pixels>, window: &mut Window) {
        self.layout
            .paint_lines(bounds, self.line, self.outline, window);
    }
}
/// The line where two panes, or the content and the sidebar, meet (#1028):
/// `strong` under the pointer and during a drag. Opaque over the panes'
/// shade, so two that cross don't darken each other.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(in crate::tmux_snapshot) struct Lines {
    pub rest: Hsla,
    pub strong: Hsla,
}
impl Lines {
    /// The preset's own line when it names one (#746: Linen), else Bezel's
    /// hairline, its strong one at high contrast.
    pub fn of(theme: &crate::config::Theme, palette: &bezel_theme::Theme) -> Self {
        let own = match theme.contrast {
            crate::contrast::Contrast::High => palette.border_strong,
            _ => palette.border,
        };
        let on = |line| bezel_theme::flatten(line, palette.terminal_bg);
        Self {
            rest: on(theme.card_border.map_or(own, |value| rgb(value).into())),
            strong: on(palette.ink(STRONG)),
        }
    }
}
/// How much of the text's ink the stronger line has.
const STRONG: f32 = 0.28;
impl SnapshotView {
    pub(in crate::tmux_snapshot) fn card_surfaces(&self, width: f32) -> Option<CardSurfaces> {
        let mut layout = self.card_layout(width)?;
        if let Some(preview) = self.divider_content_preview() {
            layout = layout.reflow(&preview.regions);
        }
        let theme = self.theme();
        let lines = Lines::of(&theme, &super::super::design::palette(&theme));
        let outline = self.outlines();
        Some(CardSurfaces {
            layout,
            line: if outline { lines.strong } else { lines.rest },
            outline,
        })
    }
    /// Whether every pane and the page have an outline: with macOS "Increase
    /// contrast" on, or the app's own high contrast.
    pub(in crate::tmux_snapshot) fn outlines(&self) -> bool {
        self.chrome.contrast_increased() || self.theme().contrast == crate::contrast::Contrast::High
    }
    /// Records the terminal canvas a paint used. Headers span their cards as
    /// painted in it, so a new canvas size renders them again.
    pub(in crate::tmux_snapshot) fn record_canvas(
        &mut self,
        bounds: Bounds<Pixels>,
        cursor: Bounds<Pixels>,
        cx: &mut Context<Self>,
    ) {
        if self.input_geometry.map(|g| g.0.size) != Some(bounds.size) {
            cx.notify();
        }
        self.input_geometry = Some((bounds, cursor));
    }
}
impl Layout {
    /// The lines between panes, or round each pane (`outline`). The page
    /// under the canvas has the panes' shade, so nothing else is painted.
    pub fn paint_lines(
        &self,
        bounds: Bounds<Pixels>,
        line: Hsla,
        outline: bool,
        window: &mut Window,
    ) {
        #[cfg(test)]
        painted::begin();
        for r in &self.regions {
            let mut card = self.card_in(r, bounds.size);
            card.origin += bounds.origin;
            #[cfg(test)]
            painted::record(&r.id, card);
            if outline {
                window.paint_quad(quad(
                    card,
                    px(0.),
                    transparent_black(),
                    px(GAP),
                    line,
                    BorderStyle::Solid,
                ));
                continue;
            }
            for edge in edges(card, bounds.origin).into_iter().flatten() {
                #[cfg(test)]
                painted::record_line(edge);
                window.paint_quad(fill(snapped(edge, window.scale_factor()), line));
            }
        }
    }
}
/// The lines at a pane's left and top, where another pane is there. Each
/// starts in the corner between them, so lines that meet leave no gap.
fn edges(card: Bounds<Pixels>, canvas: Point<Pixels>) -> [Option<Bounds<Pixels>>; 2] {
    let gap = px(GAP);
    let left = card.left() > canvas.x + gap / 2.;
    let top = card.top() > canvas.y + gap / 2.;
    let from = point(
        card.left() - if left { gap } else { px(0.) },
        card.top() - if top { gap } else { px(0.) },
    );
    [
        left.then(|| Bounds::from_corners(from, point(card.left(), card.bottom()))),
        top.then(|| Bounds::from_corners(from, point(card.right(), card.top()))),
    ]
}
/// `line` on whole device pixels: a pane starts at a multiple of the cell,
/// where a 1 pt line would be blurred over three.
pub(in crate::tmux_snapshot) fn snapped(line: Bounds<Pixels>, scale: f32) -> Bounds<Pixels> {
    let snap = |at: Pixels| px((f32::from(at) * scale).round() / scale);
    Bounds::new(line.origin.map(snap), line.size.map(snap))
}
/// The card rects the last `paint_cards` on this thread painted, in window
/// coordinates, for tests.
#[cfg(test)]
pub(in crate::tmux_snapshot) mod painted {
    use super::*;
    use std::cell::RefCell;
    /// Whether the next card starts a new paint, then each card by pane id.
    type Cards = (bool, Vec<(String, Bounds<Pixels>)>);
    thread_local! {
        static CARDS: RefCell<Cards> = Default::default();
        static LINES: RefCell<Vec<Bounds<Pixels>>> = Default::default();
    }
    pub(super) fn begin() {
        CARDS.with(|c| c.borrow_mut().0 = true);
        LINES.with(|l| l.borrow_mut().clear());
    }
    pub(super) fn record(id: &str, card: Bounds<Pixels>) {
        CARDS.with(|c| {
            let mut c = c.borrow_mut();
            if std::mem::take(&mut c.0) {
                c.1.clear();
            }
            c.1.push((id.to_owned(), card));
        });
    }
    pub(super) fn record_line(line: Bounds<Pixels>) {
        LINES.with(|l| l.borrow_mut().push(line));
    }
    pub fn cards() -> Vec<(String, Bounds<Pixels>)> {
        CARDS.with(|c| c.borrow().1.clone())
    }
    /// The lines between the panes, as last painted.
    pub fn lines() -> Vec<Bounds<Pixels>> {
        LINES.with(|l| l.borrow().clone())
    }
}
