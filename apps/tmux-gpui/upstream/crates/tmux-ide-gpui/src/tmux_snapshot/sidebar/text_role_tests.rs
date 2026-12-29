#![allow(clippy::unwrap_used)]
//! The sidebar row's text on the app's text styles: the geometry it lays out
//! and the ink every role paints.
use super::*;
use crate::tmux_snapshot::{
    appearance::{Appearance, Colors, System},
    design::{InkProbes, palette, row_ink},
};
use core::prelude::v1::test;
use gpui::{Hsla, TestAppContext};

#[derive(serde::Deserialize)]
struct Preset {
    id: String,
    dark: Colors,
    light: Colors,
}

/// Every catalog preset in both variants, as the appearance the daemon
/// publishes for it.
pub(super) fn catalog() -> Vec<(String, Appearance)> {
    let presets: Vec<Preset> =
        serde_json::from_str(include_str!("../appearance/catalog.json")).unwrap();
    let variants: Vec<_> = presets
        .into_iter()
        .flat_map(|preset| {
            [
                (format!("{} (dark)", preset.id), System::Dark, preset.dark),
                (
                    format!("{} (light)", preset.id),
                    System::Light,
                    preset.light,
                ),
            ]
        })
        .map(|(name, system, theme)| {
            let appearance = Appearance {
                selected: "theme".into(),
                system,
                theme,
                options: Vec::new(),
                error: None,
                light: crate::tmux_snapshot::appearance::native::DEFAULT_LIGHT.into(),
                dark: crate::tmux_snapshot::appearance::native::DEFAULT_DARK.into(),
            };
            (name, appearance)
        })
        .collect();
    assert_eq!(variants.len(), 58, "29 presets, two variants each");
    variants
}

/// The frosted sidebar under text: the opaque surface and, where Bezel
/// frosts (dark), the frost over a white and over a black desktop; with
/// `washes`, also a row's hover fill on each.
pub(super) fn plates(theme: &Theme, washes: bool) -> Vec<Hsla> {
    let bezel = palette(theme);
    let mut bare = vec![Hsla::from(rgb(theme.surface))];
    // Light frosts too (#746 glass plan), over every checked desktop.
    if bezel.vibrancy {
        for desktop in crate::tmux_snapshot::design::DESKTOPS {
            bare.push(bezel_theme::flatten(
                bezel.vibrancy_tint(),
                rgb(desktop).into(),
            ));
        }
    }
    bare.into_iter()
        .flat_map(|plate| {
            let mut under = vec![plate];
            if washes {
                under.push(bezel_theme::flatten(bezel.element_hover, plate));
            }
            under
        })
        .collect()
}

/// The selected row's fill on each of [`plates`].
pub(super) fn selected_plates(theme: &Theme) -> Vec<Hsla> {
    let fill = crate::tmux_snapshot::design::selected_fill(theme);
    plates(theme, false)
        .into_iter()
        .map(|plate| bezel_theme::flatten(fill, plate))
        .collect()
}

/// The lowest contrast `text` reaches on `plates`.
pub(super) fn worst(text: Hsla, plates: &[Hsla]) -> f32 {
    plates
        .iter()
        .map(|plate| bezel_theme::contrast_ratio(text, *plate))
        .fold(f32::INFINITY, f32::min)
}

fn row(session: bool, count: bool, summary: Option<&str>) -> Row {
    Row {
        label: "tmux-ide".into(),
        pane_count: count.then(|| "2 panes".into()),
        selected: false,
        target: Some(if session {
            Target::Session("tmux-ide".into())
        } else {
            Target::Pane {
                session: "s".into(),
                id: "p".into(),
            }
        }),
        icon: (!session).then_some("icons/terminal.svg"),
        summary: summary.map(Into::into),
        ..Row::default()
    }
}

fn rows() -> Vec<Row> {
    let mut selected = row(true, true, Some("Real project"));
    selected.selected = true;
    vec![
        row(true, true, None),
        row(true, false, None),
        row(false, false, None),
        row(false, true, None),
        row(true, false, Some("Real project")),
        row(
            true,
            false,
            Some("A project · Another project · A third project · And a fourth one"),
        ),
        selected,
    ]
}

struct Rows(Theme);
impl Render for Rows {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::tmux_snapshot::design::prepare(&self.0, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::of(cx);
        div().w(px(208.)).flex().flex_col().children(
            rows()
                .iter()
                .enumerate()
                .map(|(index, row)| render_row(index, row, &self.0, &bezel, painter)),
        )
    }
}

fn height(cx: &mut VisualTestContext, selector: String) -> f32 {
    f32::from(cx.debug_bounds(selector.leak()).unwrap().size.height)
}

/// A one-line row is 30 pt (#1028), a taller one its lines and 4 pt above and
/// below: a session
/// row with its count, without it, a fleet row with its icon, with a count,
/// and a session under a one- and a two-line activity summary.
#[gpui::test]
fn row_geometry_holds_at_the_default_text_size(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Rows(Theme::default()));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let rows: Vec<f32> = (0..6)
        .map(|index| height(cx, format!("tmux-sidebar-row-{index}")))
        .collect();
    assert_eq!(rows, [46.0, 30.0, 30.0, 46.0, 46.0, 62.0]);
    // A row's label starts after its padding, its icon and the gap.
    let row = cx.debug_bounds("tmux-sidebar-row-2").unwrap();
    let label = cx.debug_bounds("tmux-sidebar-label-2").unwrap();
    assert_eq!(label.left() - row.left(), px(8. + 16. + 8.));
}

/// Project and machine names are medium, everything under them regular, at
/// one size (#1132).
#[test]
fn only_projects_and_machines_are_medium() {
    use crate::typography::TEXT;
    assert_eq!(style(Kind::Heading), TEXT.medium());
    assert_eq!(style(Kind::Machine), TEXT.medium());
    assert_eq!(style(Kind::Window), TEXT);
    assert_eq!(style(Row::default().kind), TEXT);
}

/// Each text role a row paints (label, count, activity summary) is the row
/// ink, and reads at 4.5:1 on the frosted sidebar under every row fill, in
/// every catalog variant.
#[gpui::test]
fn every_row_text_role_reads_on_the_frosted_sidebar(cx: &mut TestAppContext) {
    cx.update(|cx| cx.set_global(InkProbes::default()));
    let (view, cx) = cx.add_window_view(|_, _| Rows(Theme::default()));
    let mut failures = Vec::new();
    for (name, appearance) in catalog() {
        let theme = appearance.native();
        view.update(cx, |view, _| view.0 = theme.clone());
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let (_, muted) = row_ink(&theme);
        let (label, caption) = crate::tmux_snapshot::ink::selected(&theme);
        // #746 v3: an unselected row (0) takes the middle label ink, the
        // selected one (6) the full text.
        let middle = crate::tmux_snapshot::design::row_label(&theme);
        let (resting, selected) = (plates(&theme, true), selected_plates(&theme));
        let probes = cx.update(|_, cx| cx.global::<InkProbes>().0.clone());
        for (key, ink) in [
            ("sidebar-label-0", middle),
            ("sidebar-label-6", label),
            ("sidebar-count-0", muted),
            ("sidebar-count-6", caption),
            ("sidebar-summary-4", muted),
            ("sidebar-summary-6", caption),
        ] {
            let painted = probes.get(key).copied();
            if painted != Some(rgb(ink).into()) {
                failures.push(format!("{name}: {key} painted {painted:?}"));
                continue;
            }
            let plates = if key.ends_with('6') {
                &selected
            } else {
                &resting
            };
            let ratio = worst(rgb(ink).into(), plates);
            if ratio < 4.5 {
                failures.push(format!("{name}: {key} is {ratio:.2}:1"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
