#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;

#[test]
fn oklab_round_trips_and_mixes_like_bezels_toward() {
    for value in [0x000000, 0xffffff, 0x211f1b, 0xf7f4ee, 0x2e3440, 0x984822] {
        assert_eq!(mix_oklab(value, 0xffffff, 0.), value);
        assert_eq!(mix_oklab(0x000000, value, 1.), value);
    }
    assert!((lstar(0xffffff) - 100.).abs() < 0.01);
    assert!(lstar(0x000000).abs() < 0.01);
}

/// A theme whose ANSI colours are its foreground, so only the foreground's
/// contrast decides.
/// The selected row's fill stands apart from the sidebar by lightness alone,
/// over a white desktop and over a black one, in every catalog theme.
#[test]
fn the_selected_fill_stands_off_the_frosted_sidebar() {
    use crate::tmux_snapshot::design::{DESKTOPS, palette, selected_fill};
    let light = |c: gpui::Hsla| lstar(u32::from(gpui::Rgba::from(c)) >> 8);
    for (name, theme) in crate::tmux_snapshot::ink::tests::catalog_themes() {
        let bezel = palette(&theme);
        for desktop in DESKTOPS {
            let plate = if bezel.vibrancy {
                bezel_theme::flatten(bezel.vibrancy_tint(), gpui::rgb(desktop).into())
            } else {
                gpui::rgb(theme.surface).into()
            };
            let fill = bezel_theme::flatten(selected_fill(&theme), plate);
            let step = (light(fill) - light(plate)).abs();
            assert!(step >= 3., "{name} over #{desktop:06x}: {step:.1} L*");
        }
    }
}

#[test]
fn a_danger_plate_darkens_only_as_far_as_its_white_label_needs() {
    // Already reads: unchanged.
    assert_eq!(darken_for(0x9b1c1c, 0xffffff, 4.6), 0x9b1c1c);
    // Bright red: darkened, hue kept, just past 4.6:1.
    let bright = 0xff6467;
    let dark = darken_for(bright, 0xffffff, 4.6);
    assert!(crate::contrast::ratio(0xffffff, dark) >= 4.6);
    assert!(lstar(dark) < lstar(bright));
    assert!(crate::contrast::ratio(0xffffff, mix_oklab(dark, bright, 0.1)) < 4.7);
}

/// c5: every catalog theme's destructive button label reads at 4.5:1.
#[test]
fn every_destructive_label_reads_on_its_plate() {
    for (name, theme) in crate::tmux_snapshot::ink::tests::catalog_themes() {
        let bezel = crate::tmux_snapshot::design::palette(&theme);
        let plate = u32::from(gpui::Rgba::from(bezel.danger_strong)) >> 8;
        let ratio = crate::contrast::ratio(0xffffff, plate);
        assert!(ratio >= 4.5, "{name}: {ratio:.2}:1 on #{plate:06x}");
    }
}
