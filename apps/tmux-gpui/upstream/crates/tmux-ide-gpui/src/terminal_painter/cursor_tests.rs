#![allow(clippy::unwrap_used)]
use super::*;
use crate::contrast::ratio;
use crate::tmux_snapshot::ink::tests::catalog_themes;
use core::prelude::v1::test;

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
