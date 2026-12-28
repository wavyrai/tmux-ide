//! The active pane's cursor: solid, at full strength, with what is under a
//! block drawn again in an ink that reads on it (#1028).
use super::cursor_glide::Drawn;
use super::*;
use herdr_client::protocol::CursorState;

/// The least contrast between the cursor and the cell it is on.
const CURSOR_CONTRAST: f32 = 3.;
/// The least contrast between the block and the character under it.
const TEXT_CONTRAST: f32 = 4.5;

/// The cursor's colour on a cell filled with `cell`, and the ink of the
/// character under a block: `cursor`, moved only when the cell hides it, and
/// the cell's own fill, moved only when it wouldn't read.
pub(super) fn colors(cursor: Hsla, cell: u32) -> (u32, u32) {
    let packed = u32::from(Rgba::from(cursor)) >> 8;
    // A little over each, as 8-bit rounding can land just under.
    let block = crate::contrast::ink(packed, &[cell], CURSOR_CONTRAST + 0.1);
    (
        block,
        crate::contrast::ink(cell, &[block], TEXT_CONTRAST + 0.1),
    )
}

/// How many cells the character at (`x`, `y`) takes: a cursor covers the whole
/// of a wide one.
fn cells_across(frame: FrameView<'_>, x: usize, y: usize) -> f32 {
    let wide = frame.cell(x, y).is_some_and(|cell| !cell.skip)
        && frame.cell(x + 1, y).is_some_and(|next| next.skip);
    if wide { 2. } else { 1. }
}

impl TerminalPainter {
    /// The outline of a cursor in a pane that isn't selected.
    pub(super) fn paint_resting(
        &self,
        frame: FrameView<'_>,
        cursor: &CursorState,
        origin: Point<Pixels>,
        cell_width: f32,
        window: &mut Window,
    ) {
        let (x, y) = (usize::from(cursor.x), usize::from(cursor.y));
        let at = point(px(x as f32 * cell_width), px(y as f32 * self.cell_height));
        let full = size(
            px(cells_across(frame, x, y) * cell_width),
            px(self.cell_height),
        );
        window.paint_quad(outline(
            Bounds::new(origin + at, full),
            self.overlay.resting,
            BorderStyle::Solid,
        ));
    }

    /// Paints the cursor at `drawn`, on its way to its cell, and returns how
    /// many glyphs failed.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn paint_cursor(
        &self,
        frame: FrameView<'_>,
        cursor: &CursorState,
        drawn: Drawn,
        origin: Point<Pixels>,
        cell_width: f32,
        font: &Font,
        window: &mut Window,
    ) -> u64 {
        let (x, y) = (usize::from(cursor.x), usize::from(cursor.y));
        let cell = frame.cell(x, y);
        let under = cell.map_or(self.theme.background, |cell| {
            cell_colors(cell, &self.theme).1
        });
        let (block, ink) = colors(self.overlay.cursor, under);
        let at = |x: f32, y: f32| origin + point(px(x * cell_width), px(y * self.cell_height));
        let full = size(
            px(cells_across(frame, x, y) * cell_width),
            px(self.cell_height),
        );
        let (offset, dimensions) = match cursor.shape {
            3 | 4 => (
                point(px(0.), px(self.cell_height - 2.)),
                size(px(cell_width), px(2.)),
            ),
            5 | 6 => (Point::default(), size(px(2.), px(self.cell_height))),
            _ => (Point::default(), full),
        };
        let bounds = Bounds::new(at(drawn.x, drawn.y) + offset, dimensions);
        window.paint_quad(fill(bounds, rgb(block)));
        let Some(cell) = cell.filter(|cell| {
            !matches!(cursor.shape, 3..=6) && !cell.skip && cell.modifier & HIDDEN == 0
        }) else {
            return 0;
        };
        // Only what the block has reached turns: it may still be gliding.
        window.with_content_mask(
            Some(ContentMask {
                bounds,
                corner_radii: Corners::default(),
            }),
            |window| {
                self.paint_under(
                    cell,
                    Bounds::new(at(x as f32, y as f32), full),
                    ink,
                    font,
                    window,
                )
            },
        )
    }

    /// `cell`'s character and lines once more, in `ink`.
    fn paint_under(
        &self,
        cell: &CellData,
        bounds: Bounds<Pixels>,
        ink: u32,
        font: &Font,
        window: &mut Window,
    ) -> u64 {
        for y in decoration_offsets(cell, self.cell_height) {
            window.paint_quad(fill(
                Bounds::new(
                    bounds.origin + point(px(0.), px(y)),
                    size(bounds.size.width, px(1.)),
                ),
                rgb(ink),
            ));
        }
        if let Some(graphic) = Graphic::from_symbol(&cell.symbol) {
            graphic.rectangles(bounds, window.scale_factor(), |bounds| {
                window.paint_quad(fill(bounds, rgb(ink)));
            });
            return 0;
        }
        if cell.symbol.is_empty() || cell.symbol == " " {
            return 0;
        }
        let style = glyphs::style(cell.modifier);
        let shaped = self.shape(font, style, &cell.symbol, window);
        let painted = paint_glyphs(
            &shaped,
            bounds.origin,
            px(self.cell_height),
            rgb(ink).into(),
            window,
        );
        u64::from(painted.is_err())
    }
}

#[cfg(test)]
#[path = "cursor_tests.rs"]
mod tests;
