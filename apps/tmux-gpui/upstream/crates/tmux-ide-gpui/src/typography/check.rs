//! The text check (#1132): outside `typography` no source file sets a size, a
//! line height or a weight, and Bezel's elements that bring their own text get
//! ours in the same chain of calls. It reads Rust tokens, as the spacing check
//! does, so it can't see inside Bezel.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::*;
use crate::lattice::source::{app_files, test_item_end};
use core::prelude::v1::test;
use proc_macro2::{TokenStream, TokenTree};

/// Files with text of their own, and why.
const OWN_TEXT: [(&str, &str); 7] = [
    (
        "tmux_native_surface.rs",
        "the terminal's rows, whose height it takes as `line_height`",
    ),
    ("typography.rs", "the styles themselves"),
    ("terminal_painter.rs", "the terminal's text"),
    ("terminal_painter/rows.rs", "the terminal's text"),
    ("terminal_painter/sprites.rs", "the terminal's text"),
    (
        "tmux_snapshot/visual_capture_parity.rs",
        "draws the terminal's text to compare it",
    ),
    (
        "tmux_snapshot/agent_spinner.rs",
        "keeps the size and font of the words its mark is drawn in",
    ),
];

/// GPUI's and Bezel's calls that set a size, a line height or a weight.
const SETTERS: [&str; 13] = [
    "text_size",
    "text_xs",
    "text_sm",
    "text_base",
    "text_lg",
    "text_xl",
    "text_2xl",
    "text_3xl",
    "text_style",
    "text_style_at",
    "line_height",
    "font_weight",
    "with_metrics",
];

/// The same as fields of a text style.
const FIELDS: [&str; 3] = ["font_size", "line_height", "font_weight"];

/// Bezel's elements with words in its own sizes.
const BEZELS: [&str; 16] = [
    "control_size",
    "button",
    "toggle_group_item",
    "page_subtitle",
    "badge",
    "warning_strip",
    "error_strip",
    "kbd_hint",
    "dialog_title",
    "dialog_body",
    "error_row",
    "menu_row",
    "key_cap",
    "popover_card",
    "dialog_field",
    "status_bar",
];

/// Bezel's elements whose words are out of reach: draw them here instead.
const NEVER: [&str; 5] = [
    "empty_state",
    "menu_heading",
    "key_hint",
    "key_hint_text",
    "ghost_label",
];

fn is(tree: Option<&TokenTree>, text: &str) -> bool {
    tree.is_some_and(|tree| tree.to_string() == text)
}

fn starts_with_typography(value: Option<&TokenTree>) -> bool {
    is(value, "typography")
}

/// Whether the calls chained after the one whose arguments are at `at` set
/// one of our styles.
fn typeset_later(trees: &[TokenTree], mut at: usize) -> bool {
    while is(trees.get(at + 1), ".") {
        if is(trees.get(at + 2), "typeset") {
            return true;
        }
        if !matches!(trees.get(at + 3), Some(TokenTree::Group(_))) {
            return false;
        }
        at += 3;
    }
    false
}

fn scan(file: &str, tokens: TokenStream, found: &mut Vec<String>) {
    let trees: Vec<_> = tokens.into_iter().collect();
    let mut at = 0;
    while at < trees.len() {
        if let Some(end) = test_item_end(&trees, at) {
            at = end;
            continue;
        }
        match &trees[at] {
            TokenTree::Group(group) => scan(file, group.stream(), found),
            TokenTree::Ident(word) => {
                let word = word.to_string();
                let word = word.as_str();
                let before = at.checked_sub(1).and_then(|at| trees.get(at));
                // A dot, but not the two of `..button("Set up", act)`.
                let method = is(before, ".") && !(at > 1 && is(trees.get(at - 2), "."));
                let path = is(before, ":") && at > 1 && is(trees.get(at - 2), ":");
                let args = match trees.get(at + 1) {
                    Some(TokenTree::Group(group)) => Some(group.stream()),
                    _ => None,
                };
                // `line_height()` and `text_style()` read; with a value they set.
                let sets = args.clone().is_some_and(|args| {
                    !args.is_empty() || word.starts_with("text_") && word != "text_style"
                });
                let ours = args
                    .clone()
                    .is_some_and(|args| starts_with_typography(args.into_iter().next().as_ref()));
                // Semibold belongs to the styles that have it.
                let bold = word == "SEMIBOLD" || word == "semibold";
                let loose = bold
                    || (method && SETTERS.contains(&word) && sets && !ours)
                    || (path && SETTERS.contains(&word) && args.is_none())
                    || (["FontWeight", "TextStyle"].contains(&word)
                        && is(trees.get(at + 1), ":")
                        && is(trees.get(at + 2), ":"))
                    || (FIELDS.contains(&word)
                        && !method
                        && is(trees.get(at + 1), ":")
                        && !is(trees.get(at + 2), ":")
                        && !starts_with_typography(trees.get(at + 2)));
                let bezels = args.is_some()
                    && (method
                        || path
                            && at > 2
                            && (is(trees.get(at - 3), "popover") || is(trees.get(at - 3), "drag")));
                let untouched = bezels && BEZELS.contains(&word) && !typeset_later(&trees, at + 1);
                if loose || untouched || (bezels && NEVER.contains(&word)) {
                    let line = trees[at].span().start().line;
                    found.push(format!("src/{file}:{line} {word}"));
                }
            }
            _ => {}
        }
        at += 1;
    }
}

fn reported(source: &str) -> Vec<String> {
    let mut found = Vec::new();
    scan("view.rs", source.parse().unwrap(), &mut found);
    found
}

#[test]
fn every_text_is_in_one_of_the_seven_styles() {
    let files = app_files();
    for (file, _) in OWN_TEXT {
        assert!(files.iter().any(|(name, _)| name == file), "{file} is gone");
    }
    let mut found = Vec::new();
    for (file, tokens) in files {
        if !OWN_TEXT.iter().any(|(own, _)| *own == file) {
            scan(&file, tokens, &mut found);
        }
    }
    assert!(
        found.is_empty(),
        "text with a size, line height or weight of its own:\n{}\n\n\
         Use a style from src/typography.rs: `.typeset(typography::LABEL.medium())`.",
        found.join("\n"),
    );
}

#[test]
fn our_styles_and_readers_pass() {
    let source = r#"
        fn view() {
            div().typeset(typography::LABEL.medium()).weight(typography::REGULAR);
            field.with_metrics(typography::TEXT.metrics());
            bezel.button(label, style, None).h(px(32.)).typeset(typography::LABEL);
            bezel_ui::popover::menu_row(bezel, lit, None).typeset(typography::LABEL);
            controls::button("id", None, hint, icon, theme);
            let line = config.line_height() + f32::from(window.text_style().line);
            let quiet = TextStyle { font_weight: typography::REGULAR, ..style };
            // .text_size(px(12.))
            let words = ".text_size(px(12.))";
        }
        #[cfg(test)]
        mod tests { fn view() { div().text_size(px(9.)); } }
    "#;
    assert_eq!(reported(source), Vec::<String>::new());
}

#[test]
fn loose_text_is_reported() {
    for loose in [
        "div().text_size(px(12.))",
        "div().text_xs()",
        "div().text_style(TextStyle::Body)",
        "div().line_height(phi())",
        "div().font_weight(weight)",
        "div().weight(FontWeight::BOLD)",
        "vec![div().text_size(px(12.))]",
        "div().map(Styled::text_sm)",
        "TextStyle { font_size: px(12.).into(), ..style }",
        "field.with_metrics(TextStyle::Body.into())",
        "bezel.button(label, style, None).h(px(32.))",
        "bezel.error_strip(words)",
        "bezel.status_bar().occlude()",
        "bezel_ui::drag::ghost_label(text, palette).into_any_element()",
        "bezel_ui::popover::dialog_field(palette, input)",
        "div().weight(typography::SEMIBOLD)",
        "div().typeset(typography::SMALL.semibold())",
        "bezel_ui::popover::dialog_title(bezel, title)",
        "bezel.empty_state(icon, title, hint).typeset(typography::TEXT)",
    ] {
        let source = format!("fn view() {{ {loose}; }}");
        assert!(!reported(&source).is_empty(), "{loose}");
    }
}

#[test]
fn the_styles_are_the_approved_ones() {
    let shown = [TITLE, HEADING, TEXT, LABEL, SMALL, BADGE, CODE]
        .map(|style| (style.size(), style.line(), style.weight.0));
    assert_eq!(
        shown,
        [
            (20., 26., 600.),
            (16., 24., 600.),
            (14., 20., 400.),
            (13., 18., 400.),
            (12., 16., 400.),
            (11., 14., 600.),
            (12., 18., 400.),
        ]
    );
    assert_eq!(TEXT.medium().weight.0, 500.);
}

/// Bezel's fields and documents come out at our sizes.
#[test]
fn a_document_has_our_sizes() {
    for style in [TITLE, HEADING, TEXT, LABEL, SMALL, BADGE, CODE] {
        let metrics = style.metrics();
        assert!((metrics.size() - style.size()).abs() < 0.001, "{style:?}");
        assert!(
            (metrics.line_height() - style.line()).abs() < 0.001,
            "{style:?}"
        );
        // Above it, a line would be drawn half a point higher.
        assert!(metrics.size() <= style.size() && metrics.line_height() <= style.line());
        assert_eq!(metrics.weight, style.weight);
    }
    // Any size a small terminal's titles can take.
    for tenth in 60..300 {
        let style = LABEL.at_most(tenth as f32 / 10.);
        let style = Style {
            line: (style.line * 2.).round() / 2.,
            ..style
        };
        let metrics = style.metrics();
        assert!(metrics.size() <= style.size(), "{style:?}");
        assert!(metrics.line_height() <= style.line(), "{style:?}");
        assert!(style.line() - metrics.line_height() < 0.001, "{style:?}");
    }
    assert_eq!(LABEL.at_most(26.), LABEL);
    let low = LABEL.at_most(6.5);
    assert_eq!((low.size(), low.line()), (6.5, 9.));
}

/// How wide the Mac draws `text`: a test window's own fonts are made up.
#[cfg(target_os = "macos")]
pub(crate) fn drawn_width(text: &str, style: Style) -> f32 {
    use gpui::{FontRun, PlatformTextSystem as _};
    let fonts = gpui_apple::AppleTextSystem::new();
    let mut font = gpui::font(crate::config::Config::default().ui.family);
    font.weight = style.weight;
    let run = FontRun {
        font_id: fonts.font_id(&font).unwrap(),
        len: text.len(),
    };
    f32::from(fonts.layout_line(text, px(style.size()), &[run]).width)
}

/// The Mac's own Medium is drawn, not its Regular (the vendored
/// `bezel-gpui-apple` matches it).
#[cfg(target_os = "macos")]
#[test]
fn medium_is_drawn_heavier_than_regular() {
    let width = |style| drawn_width("Review the session cookies", style);
    assert!(width(LABEL) < width(LABEL.medium()));
    assert!(width(LABEL.medium()) < width(LABEL.semibold()));
}
