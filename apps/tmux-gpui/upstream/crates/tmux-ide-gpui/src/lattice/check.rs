//! The spacing check (#1027): every padding, margin and gap in the app's
//! source is a lattice name, an exception with a reason, or on `unmoved.txt`,
//! the list of what #1028 still has to move. Both lists must match the source
//! exactly, so new spacing fails and so does an entry that is fixed.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use super::source::{NAMES, app_files, violations};
use proc_macro2::TokenStream;
use std::collections::BTreeMap;

/// File, spacing, how often, and why it stays (#1026, #1028).
///
/// A value of 2 passes as `lattice::NUDGE` once #1028 writes it so; its entry
/// goes then. The other exceptions on #1026 aren't in the source yet, or ever:
/// - The warning icon in the close card, 2: 1 today, so on the list too.
/// - The empty room at the bottom of Home's page, 64: Bezel's own.
/// - Inside Bezel's text fields, warning strips, key caps and menu rows, 5, 6,
///   7 and 10: Bezel's own, fixed there.
const EXCEPTIONS: [(&str, &str, usize, &str); 13] = [
    (
        "tmux_snapshot/sidebar/footer.rs",
        "const CAPSULE_PAD = 2.",
        1,
        "optical: the round button follows the capsule's edge",
    ),
    (
        "tmux_snapshot/sidebar/footer.rs",
        ".p(px(CAPSULE_PAD))",
        1,
        "optical: the round button follows the capsule's edge",
    ),
    (
        "tmux_snapshot/sidebar/footer.rs",
        ".gap(px(CAPSULE_PAD))",
        1,
        "optical: the round button follows the capsule's edge",
    ),
    (
        "tmux_snapshot/sidebar.rs",
        ".mt(px(2.))",
        1,
        "optical: the count under a name lines up with it",
    ),
    (
        "tmux_snapshot/pane_close.rs",
        ".ml(px(22.))",
        2,
        "text under the icon: the icon (14) plus GAP; written as that sum in #1028",
    ),
    (
        "tmux_snapshot/workspace_chrome.rs",
        ".pt(px(crate::titlebar::row_inset(height)))",
        1,
        "centring, not spacing: the row on the traffic lights' line",
    ),
    (
        "tmux_snapshot/pane_chrome.rs",
        ".pr(px(action_width(header, width) + if self.header_mode_visible(header, width) \
         { MODE_WIDTH + lattice::NUDGE } else { lattice::NUDGE }))",
        1,
        "computed: the width of the buttons the title must not run under",
    ),
    (
        "tmux_snapshot/sidebar/window.rs",
        "const GAP = px(1.)",
        1,
        "between sidebar rows, 1: approved on #1028",
    ),
    (
        "tmux_snapshot/sidebar_view.rs",
        ".gap(sidebar::window::GAP)",
        1,
        "between sidebar rows, 1: approved on #1028",
    ),
    (
        "tmux_snapshot/sidebar/window.rs",
        ".mt(space.lead - GAP)",
        1,
        "computed: what a placeholder's row had above it",
    ),
    (
        "chat_kit/composer.rs",
        ".pt(px(REMOVE / 2.))",
        1,
        "centring, not spacing: room for half the remove button",
    ),
    (
        "chat_kit/composer.rs",
        ".pr(px(REMOVE / 2.))",
        1,
        "centring, not spacing: room for half the remove button",
    ),
    (
        "tmux_snapshot/picker/render.rs",
        ".pt((viewport.height / 6.).min(px(80.)))",
        1,
        "placement, not spacing: the palette's top, from the window's height",
    ),
];

type Counts = BTreeMap<(String, String), usize>;

/// `unmoved.txt`: a file's path, then its spacing, one per line, with a count.
fn unmoved() -> Counts {
    let mut file = "";
    let mut counts = Counts::new();
    for line in include_str!("unmoved.txt").lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(entry) = line.strip_prefix("  ") else {
            file = line;
            continue;
        };
        let (count, spacing) = entry.split_once(' ').expect("a count, then the spacing");
        let count = count.parse().expect("a count");
        let twice = counts.insert((file.to_owned(), spacing.to_owned()), count);
        assert_eq!(twice, None, "unmoved.txt lists {file} {spacing} twice");
    }
    counts
}

#[test]
fn every_padding_margin_and_gap_is_a_lattice_name() {
    let mut allowed = unmoved();
    for (file, spacing, count, _) in EXCEPTIONS {
        *allowed
            .entry((file.to_owned(), spacing.to_owned()))
            .or_default() += count;
    }
    let found = violations(&app_files());
    let mut wrong = Vec::new();
    for ((file, spacing), lines) in &found {
        let count = allowed
            .remove(&(file.clone(), spacing.clone()))
            .unwrap_or(0);
        if lines.len() > count {
            wrong.push(format!(
                "new:   src/{file} {spacing}: {} in the source (lines {lines:?}), {count} listed",
                lines.len(),
            ));
        } else if lines.len() < count {
            wrong.push(format!(
                "fixed: src/{file} {spacing}: {} in the source, {count} listed",
                lines.len(),
            ));
        }
    }
    for ((file, spacing), count) in allowed {
        wrong.push(format!(
            "fixed: src/{file} {spacing}: 0 in the source, {count} listed"
        ));
    }
    assert!(
        wrong.is_empty(),
        "the app's spacing and its lists differ:\n{}\n\n\
         new: write a name from src/lattice.rs, such as `px(lattice::GAP)`, in place of the value.\n\
         fixed: lower or remove the entry in src/lattice/unmoved.txt or check.rs's EXCEPTIONS.",
        wrong.join("\n"),
    );
}

#[test]
fn the_names_are_the_approved_scale() {
    use super::*;
    assert_eq!(
        [NUDGE, TIGHT, SNUG, GAP, INSET, BLOCK, MARGIN],
        [2., 4., 6., 8., 12., 16., 24.]
    );
    assert_eq!(
        NAMES,
        ["NUDGE", "TIGHT", "SNUG", "GAP", "INSET", "BLOCK", "MARGIN"]
    );
}

/// What the check reports in one file called `view.rs`.
fn reported(source: &str) -> Vec<String> {
    reported_in(&[("view.rs", source)])
}

fn reported_in(files: &[(&str, &str)]) -> Vec<String> {
    let files: Vec<(String, TokenStream)> = files
        .iter()
        .map(|(file, source)| ((*file).to_owned(), source.parse().unwrap()))
        .collect();
    violations(&files)
        .into_iter()
        .map(|((file, spacing), lines)| format!("{file} {spacing} {}", lines.len()))
        .collect()
}

#[test]
fn names_zero_and_sizes_pass() {
    let source = r#"
        const HEADER: f32 = 34.;
        const PAD: f32 = crate::lattice::GAP;
        const ROOM: Pixels = px(PAD);
        fn view() {
            div().p(px(lattice::GAP)).gap(px(crate::lattice::TIGHT)).pl(px(PAD)).mt(ROOM);
            div().px(px(if wide { lattice::INSET } else if tall { lattice::GAP } else { 0. }));
            div().p_0().px(px(0.)).ml_auto().gap_0();
            div().h(px(34.)).w(px(HEADER)).size_4().border_1().rounded(px(6.)).min_h(px(26.));
            let range = px(0.)..px(5.);
            // .p(px(7.))
            let words = ".p(px(7.))";
        }
        #[cfg(test)]
        mod tests { fn view() { div().p(px(7.)); } }
    "#;
    assert_eq!(reported(source), Vec::<String>::new());
}

#[test]
fn numbers_rems_and_computed_values_are_reported() {
    for spacing in [
        ".p(px(8.))",
        ".p(px(7.))",
        ".gap(rems(0.5))",
        ".mt(relative(0.1))",
        ".pl(px(lattice::GAP + 1.))",
        ".pl(px(lattice::GAP * 2.))",
        ".pl(px(if wide { lattice::GAP } else { 6. }))",
        ".pl(px(lattice::ODD))",
        ".pl(px(bezel_theme::Theme::SPACE))",
        ".gap(space)",
        ".gap(px(room(3)))",
        ".snap_to_window_with_margin(px(8.))",
        ".px_2()",
        ".gap_x_1p5()",
        ".mt_neg_1()",
        ".p_px()",
    ] {
        assert_eq!(
            reported(&format!("fn view() {{ div(){spacing}; }}")),
            [format!("view.rs {spacing} 1")]
        );
    }
    assert_eq!(
        reported("fn view() { vec![div().p(px(7.))]; }"),
        ["view.rs .p(px(7.)) 1"],
        "inside a macro call"
    );
    assert_eq!(
        reported("fn view() { div().map(Styled::p_2); }"),
        ["view.rs ::p_2 1"]
    );
    assert_eq!(
        reported("fn view() { style.padding.left = Some(px(7.).into()); }"),
        ["view.rs .padding = 1"]
    );
}

#[test]
fn a_value_hidden_in_a_constant_or_a_helper_is_reported() {
    assert_eq!(
        reported("const SIDE: f32 = 7.; fn view() { div().p(px(SIDE)); }"),
        ["view.rs .p(px(SIDE)) 1"]
    );
    // Only arithmetic uses it, so its own name gives it away.
    assert_eq!(
        reported("const CARD_PAD: f32 = 7.; fn width(w: f32) -> f32 { w - CARD_PAD }"),
        ["view.rs const CARD_PAD = 7. 1"]
    );
    assert_eq!(
        reported("fn pad(d: Div, by: f32) -> Div { d.p(px(by)) } fn view() { pad(div(), 7.); }"),
        ["view.rs .p(px(by)) 1"]
    );
}

#[test]
fn a_constant_is_the_nearest_of_its_name() {
    let good = "pub const SIDE: f32 = lattice::GAP;";
    let bad = "pub const SIDE: f32 = 7.;";
    let by_path = "fn view() { div().p(px(super::good::SIDE)); }";
    let bare = "fn view() { div().p(px(SIDE)); }";
    let files = |view| [("good.rs", good), ("bad.rs", bad), ("view.rs", view)];
    assert_eq!(reported_in(&files(by_path)), Vec::<String>::new());
    // It can't tell which one is imported, so it takes the worst.
    assert_eq!(reported_in(&files(bare)), ["view.rs .p(px(SIDE)) 1"]);
}

#[test]
fn a_size_is_not_spacing() {
    let size = "pub(crate) const BUTTON: f32 = 32.;";
    let view = "fn view() { div().h(px(lattice::size::BUTTON)).p(px(lattice::size::BUTTON)); }";
    assert_eq!(
        reported_in(&[("lattice/size.rs", size), ("view.rs", view)]),
        ["view.rs .p(px(lattice::size::BUTTON)) 1"]
    );
}
