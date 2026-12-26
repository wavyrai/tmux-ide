#![allow(clippy::unwrap_used)]
use super::*;
use crate::contrast::ratio;
use crate::tmux_snapshot::ink::tests::catalog_themes;
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};

/// #1028: with no colour of its own the cursor is the text's, at full
/// strength, so it stands at least 3:1 off the page in every theme, dark and
/// light, and the character under it reads.
#[test]
fn the_cursor_is_the_texts_colour_and_stands_off_every_page() {
    for (name, theme) in catalog_themes() {
        let cursor = Overlay::new(&theme).cursor;
        assert_eq!(cursor, Hsla::from(rgb(theme.foreground)), "{name}");
        assert_eq!(cursor.a, 1., "{name}");
        let (block, ink) = colors(cursor, theme.background);
        assert!(ratio(block, theme.background) >= 3., "{name}");
        assert!(ratio(ink, block) >= 4.5, "{name}");
    }
}

/// A cursor colour that is set is kept while it shows, and moved only on a
/// cell that would hide it.
#[test]
fn a_set_cursor_colour_is_kept_unless_the_cell_hides_it() {
    let green = Hsla::from(rgb(0x00d060));
    assert_eq!(colors(green, 0x101010).0, 0x00d060);
    for (cursor, cell) in [
        (0x222b38, 0x181818),
        (0xe8eef6, 0xffffff),
        (0xffffff, 0xffffff),
        (0x00d060, 0x00d060),
    ] {
        let (block, ink) = colors(rgb(cursor).into(), cell);
        assert!(ratio(block, cell) >= 3., "#{cursor:06x} on #{cell:06x}");
        assert!(ratio(ink, block) >= 4.5, "#{cursor:06x} on #{cell:06x}");
    }
}

/// The quads painted for `text` (each wide character followed by its spare
/// cell) with these cursors, in cells of 10 by 20.
fn painted(cx: &mut VisualTestContext, cursor: Option<(u16, u8)>, resting: &[u16]) -> Vec<Quad> {
    let at = |x: u16, shape: u8| CursorState {
        x,
        y: 0,
        visible: true,
        shape,
    };
    let cells: Vec<_> = [("a", false), ("界", false), ("", true), ("b", false)]
        .into_iter()
        .map(|(symbol, skip)| CellData {
            symbol: symbol.into(),
            fg: 0,
            bg: 0,
            modifier: 0,
            skip,
            hyperlink: None,
        })
        .collect();
    let frame = NativeFrame {
        width: 4,
        height: 1,
        cursor: cursor.map(|(x, shape)| at(x, shape)),
        rows: vec![cells.into()],
        resting: resting.iter().map(|x| at(*x, 0)).collect(),
    };
    cx.draw(Point::default(), size(px(200.), px(100.)), move |_, _| {
        canvas(
            |_, _, _| (),
            move |_, _, window, cx| {
                let mut painter = TerminalPainter::default();
                painter.set_appearance(14., 20., Theme::default());
                painter.set_card_backed(true);
                painter.paint_view(
                    FrameView::Rows(&frame),
                    Point::default(),
                    None,
                    10.,
                    &font("Menlo"),
                    &[],
                    &[],
                    None,
                    None,
                    window,
                    cx,
                );
            },
        )
        .size_full()
    });
    cx.update(|window, _| window.painted_quads())
}

fn cell_box(cx: &mut VisualTestContext, x: f32, width: f32) -> Bounds<ScaledPixels> {
    let scale = cx.update(|window, _| window.scale_factor());
    Bounds::new(point(px(x), px(0.)), size(px(width), px(20.))).scale(scale)
}

/// The solid block covers one cell, or both of a wide character's; from the
/// spare cell it covers only that one.
#[gpui::test]
fn the_block_is_as_wide_as_the_character_under_it(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Empty);
    let block = Hsla::from(rgb(Theme::default().foreground)).into();
    for (x, left, width) in [(0, 0., 10.), (1, 10., 20.), (2, 20., 10.), (3, 30., 10.)] {
        let quads = painted(cx, Some((x, 0)), &[]);
        assert_eq!(quads.len(), 1, "cursor at {x}");
        assert_eq!(quads[0].bounds, cell_box(cx, left, width), "cursor at {x}");
        assert_eq!(quads[0].background, block, "cursor at {x}");
    }
    assert!(painted(cx, None, &[]).is_empty());
}

/// A pane that isn't selected shows an outline and no fill, as wide as the
/// character it is around.
#[gpui::test]
fn a_hollow_cursor_goes_around_the_whole_character(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Empty);
    let quads = painted(cx, None, &[0, 1, 3]);
    let around = [(0., 10.), (10., 20.), (30., 10.)];
    // gpui paints an outline as its four sides, all with the whole's bounds.
    assert_eq!(quads.len(), 4 * around.len());
    let line = cx.update(|window, _| px(1.).scale(window.scale_factor()));
    for (quad, (left, width)) in quads
        .iter()
        .zip(around.into_iter().flat_map(|around| [around; 4]))
    {
        assert_eq!(quad.bounds, cell_box(cx, left, width));
        assert!(quad.background.is_transparent());
        assert_eq!(quad.border_widths, Edges::all(line));
        assert_eq!(quad.border_color, Overlay::new(&Theme::default()).resting);
    }
}
