//! #1076: the app is grey and colour says what an agent is doing. Contrast in
//! every theme, on the window, a pane, and their hovered and selected rows.
use super::*;
use crate::{
    contrast::{Contrast, ratio},
    tmux_snapshot::{
        design::{self, palette, selected_plates},
        ink,
        status::Status,
    },
};
use core::prelude::v1::test;

/// Every theme as the picker offers it, at both contrast settings.
fn themes() -> Vec<(String, Theme)> {
    let catalog = ink::tests::catalog_themes();
    // The 28 themes, and Match macOS in light and dark.
    assert_eq!(catalog.len(), 30);
    let high = catalog.clone().into_iter().map(|(name, theme)| {
        let theme = Theme {
            contrast: Contrast::High,
            ..theme
        };
        (format!("{name}, increased contrast"), theme)
    });
    catalog.into_iter().chain(high).collect()
}

fn neutral(dark: bool) -> Theme {
    let name = if dark { "neutral-dark (" } else { "neutral (" };
    ink::tests::catalog_themes()
        .into_iter()
        .find(|(id, _)| id.starts_with(name))
        .map(|(_, theme)| theme)
        .unwrap_or_else(|| panic!("{name}"))
}

/// The same colour, but for a rounding.
fn near(a: u32, b: u32) -> bool {
    [16, 8, 0]
        .iter()
        .all(|s| ((a >> s) & 0xff).abs_diff((b >> s) & 0xff) <= 1)
}

/// Fails once, with every miss.
fn check(misses: Vec<String>) {
    assert!(misses.is_empty(), "{misses:#?}");
}

#[test]
fn text_and_status_colours_read_on_every_plate_in_every_theme() {
    let mut misses = Vec::new();
    for (name, theme) in themes() {
        let bezel = palette(&theme);
        let home = crate::tmux_snapshot::home::palette(&theme, theme.background);
        let (tiers, chosen) = (ink::tiers(&theme), ink::selected(&theme));
        let [pane, pane_hover, pane_chosen, window, hover, selected] = solid_plates(&theme);
        // The inks each is written in: a pane's rows are Home's.
        let rows = [pack(home.text), pack(home.text_muted)];
        let window_inks = [tiers.text, tiers.label, tiers.muted];
        let mut check = |what: &str, inks: &[u32], plate: u32| {
            for ink in inks {
                let got = ratio(*ink, plate);
                if got < 4.5 {
                    misses.push(format!(
                        "{name}: {what} #{ink:06x} on #{plate:06x} is {got:.2}"
                    ));
                }
            }
        };
        check("text", &window_inks, pane);
        check("text", &window_inks, window);
        check("text", &window_inks, hover);
        check("text", &[chosen.0, chosen.1], selected);
        for plate in [pane, pane_hover, pane_chosen] {
            check("row text", &rows, plate);
        }
        let status = [bezel.busy, bezel.warning, bezel.success, bezel.danger].map(pack);
        for plate in solid_plates(&theme) {
            check("status", &status, plate);
        }
    }
    check(misses);
}

/// Each status in a sidebar row, over the frost on any desktop.
#[test]
fn status_words_read_on_the_frosted_sidebar() {
    let mut misses = Vec::new();
    for (name, theme) in themes() {
        let mut plates = ink::surfaces(&theme);
        plates.extend(selected_plates(&theme));
        for status in Status::ALL {
            let ink = design::row_text(&theme, status.color(&theme));
            for plate in &plates {
                let got = ratio(ink, *plate);
                if got < 4.5 {
                    misses.push(format!("{name}: {status:?} on #{plate:06x} is {got:.2}"));
                }
            }
        }
    }
    check(misses);
}

#[test]
fn the_keyboards_outline_is_grey_and_shows_on_every_plate() {
    let mut misses = Vec::new();
    for (name, theme) in themes() {
        let outline = pack(palette(&theme).ring);
        let channel = |shift: u32| (outline >> shift) & 0xff;
        let (least, most) = (
            channel(0).min(channel(8)).min(channel(16)),
            channel(0).max(channel(8)).max(channel(16)),
        );
        assert!(most - least <= 4, "{name}: #{outline:06x} is not grey");
        for plate in solid_plates(&theme) {
            let got = ratio(outline, plate);
            if got < theme.contrast.mark_ratio() {
                misses.push(format!("{name}: outline on #{plate:06x} is {got:.2}"));
            }
        }
    }
    check(misses);
}

/// The four colours of the note, where they read as they are.
#[test]
fn the_status_colours_are_the_same_in_every_theme() {
    let (dark, light) = (
        [0x7ab0ff, 0xf2b84b, 0x58c492, 0xff8a7f],
        [0x1f5fbf, 0x865600, 0x1a7146, 0xb3352a],
    );
    for (name, theme) in themes() {
        let want = if super::dark(&theme) { dark } else { light };
        assert_eq!(Status::ALL.map(|s| s.color(&theme)), want, "{name}");
    }
    for (is_dark, want) in [(true, dark), (false, light)] {
        let theme = neutral(is_dark);
        assert_eq!(Status::ALL.map(|s| s.ink(&theme)), want);
    }
}

#[test]
fn neutral_draws_its_own_greys() {
    for (is_dark, window, pane, hover, selected, button, on_button) in [
        (
            true, 0x111112, 0x1a1a1b, 0x202021, 0x262627, 0xececea, 0x161616,
        ),
        (
            false, 0xf3f3f2, 0xfdfdfc, 0xededeb, 0xe4e4e2, 0x1f1f1e, 0xfafaf9,
        ),
    ] {
        let theme = neutral(is_dark);
        assert_eq!((theme.surface, theme.background), (window, pane));
        for (at, want) in [(1, hover), (2, selected), (4, hover), (5, selected)] {
            let got = solid_plates(&theme)[at];
            assert!(near(got, want), "{at}: #{got:06x}, not #{want:06x}");
        }
        let bezel = palette(&theme);
        assert_eq!(
            (pack(bezel.solid), pack(bezel.on_solid)),
            (button, on_button)
        );
        // Quiet text on the selected row (4.35 on the brighter grey of #1028).
        assert!(ratio(theme.muted, solid_plates(&theme)[5]) >= 4.5);
    }
}

#[test]
fn the_main_button_is_the_text_colour_with_a_label_that_reads() {
    for (name, theme) in themes() {
        let bezel = palette(&theme);
        let (fill, label) = (pack(bezel.solid), pack(bezel.on_solid));
        if theme.app.is_none() {
            assert!(near(fill, theme.foreground), "{name}: #{fill:06x}");
        }
        let got = ratio(label, fill);
        assert!(
            got >= 4.5,
            "{name}: #{label:06x} on #{fill:06x} is {got:.2}"
        );
    }
}

#[test]
fn the_bubble_a_chip_and_the_permission_card_stand_out_and_their_text_reads() {
    let mut misses = Vec::new();
    for (name, theme) in themes() {
        let bezel = palette(&theme);
        let step = ratio(pack(bubble(&bezel)), pack(bezel.terminal_bg));
        if !(1.25..1.36).contains(&step) {
            misses.push(format!("{name}: the bubble is {step:.2} from the pane"));
        }
        let step = ratio(pack(chip(&bezel)), pack(bezel.terminal_bg));
        if !(1.17..1.25).contains(&step) {
            misses.push(format!("{name}: a chip is {step:.2} from the pane"));
        }
        for (what, fill) in [
            ("bubble", bubble(&bezel)),
            ("chip", chip(&bezel)),
            ("card", permission_card(&bezel)),
        ] {
            let on = inked_on(&bezel, fill);
            for color in [on.text, on.text_muted, on.warning] {
                let got = ratio(pack(color), pack(fill));
                if got < 4.5 {
                    misses.push(format!("{name}: text on the {what} is {got:.2}"));
                }
            }
        }
    }
    check(misses);
}

/// Deleting and closing stay red, as the button is drawn.
#[test]
fn a_destructive_button_stays_red() {
    use crate::tmux_snapshot::controls::{ButtonStyle, text_button};
    use gpui::Styled as _;
    for (name, theme) in themes() {
        let mut button = text_button("delete", "Delete", "", ButtonStyle::Destructive, &theme);
        let fill = match button.style().background.clone() {
            Some(gpui::Fill::Color(fill)) => fill.as_solid(),
            None => None,
        };
        let red = gpui::Rgba::from(fill.unwrap_or_else(|| panic!("{name}: no fill")));
        assert!(red.r > 2. * red.g && red.r > 2. * red.b, "{name}: {red:?}");
    }
}

/// The approved look (#1076): Neutral's sidebar is darker than its panes,
/// whatever desktop shows through it, and close to the grey it names.
#[test]
fn neutrals_sidebar_is_darker_than_its_panes_on_any_desktop() {
    for dark in [true, false] {
        let theme = neutral(dark);
        let bezel = palette(&theme);
        assert!(bezel.vibrancy);
        let light = |color: u32| crate::contrast::luminance(color);
        for desktop in design::DESKTOPS {
            let sidebar = pack(flatten(bezel.vibrancy_tint(), rgb(desktop).into()));
            println!("sidebar {dark} over {desktop:06x}: {sidebar:06x}");
            assert!(light(sidebar) < light(theme.background), "{sidebar:06x}");
            let away = (sidebar & 0xff).abs_diff(theme.surface & 0xff);
            assert!(away <= 6, "{sidebar:06x} for {:06x}", theme.surface);
        }
    }
}
