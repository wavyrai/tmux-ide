#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;

#[path = "controls_tests/accessibility.rs"]
mod accessibility;

struct Controls;
impl Render for Controls {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::default();
        div()
            .flex()
            .items_start()
            .child(button("icon-only", None, "Refresh", Icon::Refresh, &theme))
            .child(button(
                "labelled",
                Some("Switch"),
                "Switch session",
                Icon::Sessions,
                &theme,
            ))
    }
}

#[gpui::test]
fn compact_controls_have_the_approved_sizes(cx: &mut TestAppContext) {
    let (_, cx) = cx.add_window_view(|_, _| Controls);
    cx.simulate_resize(size(px(640.), px(400.)));
    cx.update(|window, cx| {
        window.refresh();
        let _ = window.draw(cx);
    });
    let icon = cx.debug_bounds("icon-only").unwrap();
    let labelled = cx.debug_bounds("labelled").unwrap();
    // An icon alone is 28 pt, a button with words 32 (#1028).
    assert_eq!(icon.size, size(px(28.), px(28.)));
    assert_eq!(labelled.size.height, px(32.));
    assert_eq!(labelled.left(), icon.right());
}

struct Hinted(&'static str);
impl Render for Hinted {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        button("hinted", None, self.0, Icon::Refresh, &Theme::default())
    }
}
/// A button's tooltip shows its key by itself, not among the words.
#[gpui::test]
fn a_buttons_tooltip_shows_its_key_apart(cx: &mut TestAppContext) {
    for (hint, apart) in [("Home · F1", true), ("Refresh sessions", false)] {
        cx.update(|cx| crate::tmux_snapshot::design::prepare(&Theme::default(), false, cx));
        let (_, cx) = cx.add_window_view(|_, _| Hinted(hint));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        let button = cx.debug_bounds("hinted").unwrap();
        cx.simulate_mouse_move(button.center(), None, Modifiers::default());
        cx.executor()
            .advance_clock(std::time::Duration::from_secs(1));
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
        assert!(cx.debug_bounds("tooltip-words").is_some(), "{hint}");
        assert_eq!(cx.debug_bounds("tooltip-key").is_some(), apart, "{hint}");
    }
}

#[path = "controls_tests/unavailable.rs"]
mod unavailable;

#[test]
fn separator_is_bezels_faint_hairline_and_its_strong_one_in_high_contrast() {
    let normal = Theme::default();
    let high = Theme {
        contrast: crate::contrast::Contrast::High,
        ..Theme::default()
    };
    assert_eq!(
        separator(&normal),
        crate::tmux_snapshot::design::palette(&normal).border_faint
    );
    assert_eq!(
        separator(&high),
        crate::tmux_snapshot::design::palette(&high).border_strong
    );
    assert_ne!(separator(&normal), separator(&high));
}

#[test]
fn a_tooltip_shows_a_function_key_apart_from_its_words() {
    assert_eq!(split_key("Home · F1"), ("Home", Some("F1")));
    assert_eq!(
        split_key("Show or hide sidebar · F10"),
        ("Show or hide sidebar", Some("F10"))
    );
    for whole in ["Browse sessions…", "spark · Failed"] {
        assert_eq!(split_key(whole), (whole, None));
    }
}
