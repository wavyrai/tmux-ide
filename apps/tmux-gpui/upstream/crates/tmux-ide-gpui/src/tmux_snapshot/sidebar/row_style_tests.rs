#![allow(clippy::unwrap_used)]
//! The sidebar row's fills, corners and inks.
use super::*;
use core::prelude::v1::test;
use gpui::{Hsla, Modifiers, TestAppContext};

fn row(selected: bool) -> Row {
    Row {
        label: "tmux-ide".into(),
        pane_count: Some("2 panes".into()),
        selected,
        target: Some(Target::Session("tmux-ide".into())),
        ..Row::default()
    }
}

fn fill(element: &mut Stateful<Div>) -> Option<Hsla> {
    match element.style().background.clone()? {
        Fill::Color(background) => background.as_solid(),
    }
}

#[gpui::test]
fn a_selected_row_is_a_soft_fill_without_a_ring(cx: &mut TestAppContext) {
    let theme = Theme::default();
    cx.update(|cx| {
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::from(cx.new(|_| ()).entity_id());
        let mut selected = render_row(0, &row(true), &theme, &bezel, painter);
        let mut resting = render_row(1, &row(false), &theme, &bezel, painter);
        // #1028: a soft fill, with no ring or shadow round it.
        assert_eq!(
            fill(&mut selected),
            Some(crate::tmux_snapshot::design::selected_fill(&theme))
        );
        assert!(selected.style().box_shadow.is_none());
        // At rest the hover fade has not started: the row shows the chrome.
        assert_eq!(fill(&mut resting), Some(bezel.ink(0.0)));
    });
}

/// Two rows in a window, the second with attention, so the tests can render,
/// hover and look at what was drawn.
struct Rows {
    rows: Vec<Row>,
}
impl Render for Rows {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::default();
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::of(cx);
        div().size_full().flex().flex_col().children(
            self.rows
                .iter()
                .enumerate()
                .map(|(index, row)| render_row(index, row, &theme, &bezel, painter)),
        )
    }
}

fn fade(view: &Entity<Rows>, index: usize) -> f32 {
    let painter = bezel_motion::Painter::from(view.entity_id());
    bezel_motion::hover_t(&bezel_motion::Fade::new(
        painter,
        format!("sidebar-row-{index}"),
    ))
}

#[gpui::test]
fn attention_renders_a_badge_inside_its_row(cx: &mut TestAppContext) {
    let mut loud = row(false);
    loud.attention = 2;
    let (_, cx) = cx.add_window_view(|_, _| Rows {
        rows: vec![row(false), loud],
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    assert!(cx.debug_bounds("tmux-sidebar-attention-0").is_none());
    let badge = cx.debug_bounds("tmux-sidebar-attention-1").unwrap();
    let row = cx.debug_bounds("tmux-sidebar-row-1").unwrap();
    assert!(badge.size.width > px(0.) && badge.size.height > px(0.));
    assert!(badge.left() >= row.left() && badge.right() <= row.right());
}

#[gpui::test]
fn hovering_a_row_fades_in_its_own_wash(cx: &mut TestAppContext) {
    let (view, cx) = cx.add_window_view(|_, _| Rows {
        rows: vec![row(false), row(false)],
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let first = cx.debug_bounds("tmux-sidebar-row-0").unwrap();
    cx.simulate_mouse_move(first.center(), None, Modifiers::none());
    // The fade runs on wall time (150 ms); let it finish.
    std::thread::sleep(std::time::Duration::from_millis(250));
    assert_eq!(fade(&view, 0), 1.0, "the hovered row's fade ran");
    assert_eq!(fade(&view, 1), 0.0, "its neighbour's did not");
    // At the end of its fade the row paints Bezel's hover wash.
    cx.update(|_, cx| {
        let theme = Theme::default();
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::from(view.entity_id());
        let mut hovered = render_row(0, &row(false), &theme, &bezel, painter);
        assert_eq!(fill(&mut hovered), Some(bezel.element_hover));
    });
}

/// Catalog `blue` (dark): its foreground needs the row ink to read on a
/// selected row over the frost, so the row's ink, the bare chrome ink and
/// Bezel's raw text tokens all differ.
fn blue() -> Theme {
    Theme {
        background: 0x000000,
        foreground: 0x3377ee,
        surface: 0x00000a,
        active: 0x2c3a64,
        muted: 0x7185a8,
        ..Theme::default()
    }
}

#[gpui::test]
fn rows_paint_the_row_ink_and_a_filled_badge(cx: &mut TestAppContext) {
    let theme = blue();
    let (label, _) = crate::tmux_snapshot::ink::selected(&theme);
    cx.update(|cx| {
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::from(cx.new(|_| ()).entity_id());
        let mut element = render_row(0, &row(true), &theme, &bezel, painter);
        let painted = element.style().text.color;
        assert_eq!(painted, Some(rgb(label).into()));
        let mut badge = attention_badge(&theme, 2, 0, false);
        let fill = match badge.style().background.clone() {
            Some(Fill::Color(background)) => background.as_solid(),
            None => None,
        };
        // The "needs input" pill's wash (#746).
        let (wash, _) = crate::tmux_snapshot::agent_indicator::attention_pill_colors(
            &theme,
            crate::tmux_snapshot::agent_indicator::Plate::Sidebar,
        );
        assert_eq!(fill, Some(wash));
    });
}

struct BlueRows;
impl Render for BlueRows {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = blue();
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::of(cx);
        let mut loud = row(false);
        loud.attention = 3;
        div().size_full().flex().flex_col().children(
            [row(true), loud]
                .iter()
                .enumerate()
                .map(|(index, row)| render_row(index, row, &theme, &bezel, painter))
                .collect::<Vec<_>>(),
        )
    }
}

#[gpui::test]
fn rows_paint_their_text_in_the_row_ink(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::design::InkProbes;
    let theme = blue();
    let (label, caption) = crate::tmux_snapshot::ink::selected(&theme);
    cx.update(|cx| cx.set_global(InkProbes::default()));
    let (_, cx) = cx.add_window_view(|_, _| BlueRows);
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|_, cx| {
        let probes = &cx.global::<InkProbes>().0;
        assert_eq!(probes.get("sidebar-label-0"), Some(&rgb(label).into()));
        assert_eq!(probes.get("sidebar-count-0"), Some(&rgb(caption).into()));
        assert_eq!(
            probes.get("sidebar-badge-1"),
            Some(
                &rgb(
                    crate::tmux_snapshot::agent_indicator::attention_pill_colors(
                        &theme,
                        crate::tmux_snapshot::agent_indicator::Plate::Sidebar,
                    )
                    .1
                )
                .into()
            )
        );
    });
}

#[gpui::test]
fn a_selected_row_has_the_rows_corners(cx: &mut TestAppContext) {
    let theme = blue();
    cx.update(|cx| {
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::from(cx.new(|_| ()).entity_id());
        // #1028, option A: a row that takes a fill has 10 pt corners.
        let mut capsule = div().rounded(px(10.));
        let mut element = render_row(0, &row(true), &theme, &bezel, painter);
        assert_eq!(
            element.style().corner_radii.top_left,
            capsule.style().corner_radii.top_left
        );
    });
}

/// r4: a row listed from a machine that is away paints the muted ink; its
/// needs-input badge keeps its full-strength wash (last known).
#[gpui::test]
fn an_away_row_is_muted_and_keeps_its_needs_input_badge(cx: &mut TestAppContext) {
    let theme = Theme::default();
    let (label, muted) = crate::tmux_snapshot::design::row_ink(&theme);
    assert_ne!(label, muted);
    cx.update(|cx| {
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::from(cx.new(|_| ()).entity_id());
        let mut away = row(false);
        away.away = true;
        away.attention = 1;
        let mut element = render_row(0, &away, &theme, &bezel, painter);
        assert_eq!(element.style().text.color, Some(rgb(muted).into()));
        let mut badge = attention_badge(&theme, 1, 0, false);
        let fill = match badge.style().background.clone() {
            Some(Fill::Color(background)) => background.as_solid(),
            None => None,
        };
        let (wash, _) = crate::tmux_snapshot::agent_indicator::attention_pill_colors(
            &theme,
            crate::tmux_snapshot::agent_indicator::Plate::Sidebar,
        );
        assert_eq!(fill, Some(wash));
    });
}

/// "Needs input" on a pane's row and in its header is plain amber text
/// (#1028): it reads on every plate either is drawn on, in every theme.
#[test]
fn needs_input_words_read_without_a_fill() {
    use crate::tmux_snapshot::agent_indicator::{Plate, attention_ink, words_ink};
    use crate::tmux_snapshot::{ink, pane_chrome::header_plates};
    for (name, theme) in ink::tests::catalog_themes() {
        let mut row = ink::surfaces(&theme);
        row.extend(crate::tmux_snapshot::design::selected_plates(&theme));
        for (on, plates) in [
            (Plate::Sidebar, row),
            (Plate::Header, header_plates(&theme).to_vec()),
        ] {
            let ink = words_ink(&theme, on, attention_ink(&theme));
            for plate in plates {
                let ratio = crate::contrast::ratio(ink, plate);
                assert!(ratio >= 4.5, "{name} {on:?} on #{plate:06x}: {ratio:.2}");
            }
        }
    }
}
