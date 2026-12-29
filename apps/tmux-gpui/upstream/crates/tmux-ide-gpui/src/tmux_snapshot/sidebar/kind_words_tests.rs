#![allow(clippy::unwrap_used)]
use super::*;
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};

fn said(name: &str, harness: Option<&str>, chat: bool) -> Option<String> {
    kind_words(name, harness, chat).map(|words| words.full)
}

#[test]
fn words_say_only_what_the_name_does_not() {
    let claude = Some("claude-code");
    assert_eq!(said("Fix the build", claude, false).unwrap(), "Claude");
    assert_eq!(said("Fix the build", claude, true).unwrap(), "Claude chat");
    assert_eq!(said("Claude Code", claude, false), None);
    assert_eq!(said("Claude", claude, false), None);
    assert_eq!(said("Claude Code", claude, true).unwrap(), "chat");
    assert_eq!(said("Chat · Claude Code", claude, true), None);
    // A title that mentions the agent does not say which agent runs it.
    assert_eq!(said("Tidy claude.md", claude, false).unwrap(), "Claude");
    assert_eq!(said("Fix the build", None, false).unwrap(), "Agent");
}

#[test]
fn the_words_shorten_then_go_before_the_name_is_cut() {
    // A name of 100.
    let fit = |room, short| fit(px(room), px(100.), px(80.), short);
    let at = |room| fit(room, Some(px(35.)));
    assert_eq!(at(180.), Shown::Full);
    assert_eq!(at(179.), Shown::Short);
    assert_eq!(at(135.), Shown::Short);
    assert_eq!(at(134.), Shown::Nothing);
    assert_eq!(fit(180., None), Shown::Full);
    assert_eq!(fit(179., None), Shown::Nothing);
}

struct Sidebar {
    row: Row,
    width: f32,
}
impl Render for Sidebar {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::default();
        crate::tmux_snapshot::design::prepare(&theme, false, cx);
        let bezel = bezel_theme::Theme::of(cx).clone();
        let painter = bezel_motion::Painter::of(cx);
        div().w(px(self.width)).flex().flex_col().child(
            render_row(0, &self.row, &theme, &bezel, painter).child(
                div()
                    .debug_selector(|| "state".into())
                    .flex_none()
                    .w(px(85.))
                    .h(px(18.)),
            ),
        )
    }
}

fn draw(view: &Entity<Sidebar>, cx: &mut VisualTestContext, width: f32) -> Option<String> {
    cx.update(|window, cx| {
        cx.set_global(crate::tmux_snapshot::design::TextProbes::default());
        view.update(cx, |view, cx| {
            view.width = width;
            cx.notify();
        });
        window.draw(cx).clear(cx);
        let probes = &cx.global::<crate::tmux_snapshot::design::TextProbes>().0;
        probes.get("sidebar-words-0").cloned()
    })
}

/// The state is whole at every width, and VoiceOver has the words even when
/// the row has no room for them.
#[gpui::test]
fn a_narrow_row_drops_the_words_and_never_cuts_the_state(cx: &mut TestAppContext) {
    let name = "Rate limiting for the upload route";
    let row = Row {
        label: name.into(),
        agent: Some("a".into()),
        words: kind_words(name, Some("claude-code"), true),
        ..Row::default()
    };
    assert_eq!(pane_row::label(&row, None), format!("{name}, Claude chat"));
    let (view, cx) = cx.add_window_view(|_, _| Sidebar { row, width: 560. });
    assert_eq!(draw(&view, cx, 560.).as_deref(), Some("Claude chat"));
    let mut seen = Vec::new();
    for width in (170..=560).rev().step_by(10) {
        let words = draw(&view, cx, width as f32);
        let state = cx.debug_bounds("state").unwrap();
        let row = cx.debug_bounds("tmux-sidebar-row-0").unwrap();
        assert_eq!(state.size.width, px(85.), "{width}");
        assert!(state.right() <= row.right(), "{width}");
        // Words stand only beside a whole title, right after it.
        if words.is_some() {
            assert_eq!(
                crate::tmux_snapshot::faded::last(name),
                Some(false),
                "{width}"
            );
            let title = cx.debug_bounds("tmux-sidebar-title-0").unwrap();
            let words = cx.debug_bounds("tmux-sidebar-words-0").unwrap();
            assert_eq!(title.right(), words.left(), "{width}");
            assert!(words.right() <= state.left(), "{width}");
        }
        // Without them the title has all the room up to the state.
        else if width <= 275 {
            let title = cx.debug_bounds("tmux-sidebar-title-0").unwrap();
            assert_eq!(state.left() - title.right(), px(lattice::GAP), "{width}");
        }
        if seen.last() != Some(&words) {
            seen.push(words);
        }
    }
    assert_eq!(
        seen,
        [
            Some("Claude chat".to_owned()),
            Some("chat".to_owned()),
            None
        ]
    );
}

/// A name too long for its row fades out at its end, with no "…" (#1028); one
/// that fits doesn't fade.
#[gpui::test]
fn a_long_name_fades_and_a_whole_one_does_not(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::faded;
    let agent = "Rate limiting for the upload route";
    let project = "a-project-with-a-name-that-is-far-too-long-for-its-row";
    for (name, words) in [
        (agent, kind_words(agent, Some("claude-code"), false)),
        (project, None),
    ] {
        let row = Row {
            label: name.into(),
            words,
            ..Row::default()
        };
        let (view, cx) = cx.add_window_view(|_, _| Sidebar { row, width: 700. });
        draw(&view, cx, 700.);
        assert_eq!(faded::last(name), Some(false), "{name}");
        draw(&view, cx, 275.);
        assert_eq!(faded::last(name), Some(true), "{name}");
    }
}
