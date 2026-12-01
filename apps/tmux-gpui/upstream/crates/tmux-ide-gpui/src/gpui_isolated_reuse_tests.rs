//! The vendored GPUI's isolated cached views (`cached_isolated`) nested in
//! each other, as the chat pane's rows sit in the pane, which sits in the
//! window (#895): a view replayed inside a replayed parent must not later be
//! replayed from the frame before that.
//!
//! The owner's crash (1 Dec 2026): a chat row reused its prepaint from a
//! frame the window no longer held, and `reuse_layouts` sliced past the end
//! of the text system's previous frame.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use core::prelude::v1::test;
use gpui::*;
use std::{cell::Cell, rc::Rc};

/// A row with text and a hitbox, counting its renders and its clicks.
struct Row(Rc<Cell<usize>>, Rc<Cell<usize>>);
impl Render for Row {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.set(self.0.get() + 1);
        let clicks = self.1.clone();
        div()
            .id("row")
            .debug_selector(|| "row".into())
            .size_full()
            .on_click(move |_, _, _| clicks.set(clicks.get() + 1))
            .child("a row of text")
    }
}

/// The pane: an isolated cached row under some text of its own.
struct Pane {
    row: Entity<Row>,
}
impl Render for Pane {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child("the pane's title").child(
            self.row
                .clone()
                .cached_isolated(StyleRefinement::default().w_full().h(px(40.))),
        )
    }
}

/// The window: `lines` lines of its own text and hitboxes, then the pane,
/// isolated.
struct Top {
    pane: Entity<Pane>,
    lines: usize,
}
impl Render for Top {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        // The lines float over the pane, so the pane keeps its bounds.
        div()
            .relative()
            .size_full()
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .children((0..self.lines).map(|n| {
                        div()
                            .id(("line", n))
                            .on_click(|_, _, _| {})
                            .child(format!("window line {n}"))
                    })),
            )
            .child(
                self.pane
                    .clone()
                    .cached_isolated(StyleRefinement::default().size_full()),
            )
    }
}

fn draw(cx: &mut VisualTestContext) {
    cx.update(|window, cx| window.draw(cx).clear(cx));
}

/// Frame 1 draws everything after 40 lines of the window's own. Frame 2: the
/// window drops those lines and renders; the pane, untouched, is replayed,
/// and the row inside it with it. Frame 3: the pane renders; the row, still
/// untouched, must not be replayed from frame 1's place in the frame, which
/// frame 2 no longer holds.
#[gpui::test]
fn a_view_replayed_inside_a_replayed_parent_is_not_replayed_from_before(cx: &mut TestAppContext) {
    let renders = Rc::new(Cell::new(0));
    let clicks = Rc::new(Cell::new(0));
    let (count, clicked) = (renders.clone(), clicks.clone());
    let (top, cx) = cx.add_window_view(move |_, cx| {
        let row = cx.new(|_| Row(count, clicked));
        Top {
            pane: cx.new(|_| Pane { row }),
            lines: 40,
        }
    });
    draw(cx);
    assert_eq!(renders.get(), 1);
    top.update(cx, |top, cx| {
        top.lines = 0;
        cx.notify();
    });
    draw(cx);
    assert_eq!(renders.get(), 1, "the row was replayed with its pane");
    let pane = top.read_with(cx, |top, _| top.pane.clone());
    pane.update(cx, |_, cx| cx.notify());
    draw(cx);
    // Replayed, at the place frame 2 put it: not drawn again, and a click
    // on it lands on its own hitbox.
    assert_eq!(renders.get(), 1, "the row drew again");
    let row = cx.debug_bounds("row").expect("the row is in the frame");
    cx.simulate_click(row.center(), Modifiers::default());
    assert_eq!(clicks.get(), 1, "the click missed the row");
    // And again after another frame of each kind. (A click refreshes the
    // whole window in GPUI, so the row drew for it.)
    let drawn = renders.get();
    top.update(cx, |top, cx| {
        top.lines = 3;
        cx.notify();
    });
    draw(cx);
    pane.update(cx, |_, cx| cx.notify());
    draw(cx);
    assert_eq!(renders.get(), drawn);
    cx.simulate_click(row.center(), Modifiers::default());
    assert_eq!(clicks.get(), 2);
}

/// The row in a deferred draw inside the pane, as a popover or menu holds
/// one (review-895, round 2, item 7). A deferred draw is replayed at the
/// window's level, outside the pane's prepaint range, so the pane's replay
/// does not carry the row and cannot rebase it: only the frame stamp keeps
/// the row from replaying frame 1's range after frame 2. The row draws
/// afresh instead, and a click lands on it.
struct DeferredPane {
    row: Entity<Row>,
}
impl Render for DeferredPane {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child("the pane's title").child(deferred(
            div().w_full().h(px(40.)).child(
                self.row
                    .clone()
                    .cached_isolated(StyleRefinement::default().w_full().h(px(40.))),
            ),
        ))
    }
}

/// [`Top`], with the deferred pane.
struct DeferredTop {
    pane: Entity<DeferredPane>,
    lines: usize,
}
impl Render for DeferredTop {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .relative()
            .size_full()
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .children((0..self.lines).map(|n| {
                        div()
                            .id(("line", n))
                            .on_click(|_, _, _| {})
                            .child(format!("window line {n}"))
                    })),
            )
            .child(
                self.pane
                    .clone()
                    .cached_isolated(StyleRefinement::default().size_full()),
            )
    }
}

#[gpui::test]
fn a_deferred_view_in_a_replayed_parent_is_not_replayed_from_before(cx: &mut TestAppContext) {
    let renders = Rc::new(Cell::new(0));
    let clicks = Rc::new(Cell::new(0));
    let (count, clicked) = (renders.clone(), clicks.clone());
    let (top, cx) = cx.add_window_view(move |_, cx| {
        let row = cx.new(|_| Row(count, clicked));
        DeferredTop {
            pane: cx.new(|_| DeferredPane { row }),
            lines: 40,
        }
    });
    draw(cx);
    top.update(cx, |top, cx| {
        top.lines = 0;
        cx.notify();
    });
    draw(cx);
    let pane = top.read_with(cx, |top, _| top.pane.clone());
    pane.update(cx, |_, cx| cx.notify());
    draw(cx);
    let row = cx.debug_bounds("row").expect("the row is in the frame");
    cx.simulate_click(row.center(), Modifiers::default());
    assert_eq!(clicks.get(), 1, "the click missed the row");
}

actions!(isolated_reuse_tests, [Poke]);

/// A focused row with a key context and an action (review-895 note N8).
struct KeyedRow(FocusHandle, Rc<Cell<usize>>);
impl Render for KeyedRow {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let pokes = self.1.clone();
        div()
            .id("keyed-row")
            .key_context("KeyedRow")
            .track_focus(&self.0)
            .size_full()
            .on_action(move |_: &Poke, _, _| pokes.set(pokes.get() + 1))
            .child("a row of text")
    }
}

struct KeyedPane {
    row: Entity<KeyedRow>,
}
impl Render for KeyedPane {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child("the pane's title").child(
            self.row
                .clone()
                .cached_isolated(StyleRefinement::default().w_full().h(px(40.))),
        )
    }
}

struct KeyedTop {
    pane: Entity<KeyedPane>,
    lines: usize,
}
impl Render for KeyedTop {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .relative()
            .size_full()
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .children((0..self.lines).map(|n| {
                        div()
                            .id(("line", n))
                            .key_context("Line")
                            .on_click(|_, _, _| {})
                            .child(format!("window line {n}"))
                    })),
            )
            .child(
                self.pane
                    .clone()
                    .cached_isolated(StyleRefinement::default().size_full()),
            )
    }
}

/// The replayed row keeps its key context and its action: a key bound in
/// its context reaches it after the frames that move it (N8).
#[gpui::test]
fn a_replayed_row_keeps_its_key_context(cx: &mut TestAppContext) {
    cx.update(|cx| cx.bind_keys([KeyBinding::new("x", Poke, Some("KeyedRow"))]));
    let pokes = Rc::new(Cell::new(0));
    let poked = pokes.clone();
    let (top, cx) = cx.add_window_view(move |_, cx| {
        let row = cx.new(|cx| KeyedRow(cx.focus_handle(), poked));
        KeyedTop {
            pane: cx.new(|_| KeyedPane { row }),
            lines: 40,
        }
    });
    let focus = top.read_with(cx, |top, cx| top.pane.read(cx).row.read(cx).0.clone());
    cx.update(|window, cx| focus.focus(window, cx));
    draw(cx);
    top.update(cx, |top, cx| {
        top.lines = 0;
        cx.notify();
    });
    draw(cx);
    let pane = top.read_with(cx, |top, _| top.pane.clone());
    pane.update(cx, |_, cx| cx.notify());
    draw(cx);
    cx.simulate_keystrokes("x");
    assert_eq!(pokes.get(), 1);
    let contexts = cx.update(|window, _| {
        (window.context_stack().iter())
            .map(|c| format!("{c:?}"))
            .collect::<Vec<_>>()
    });
    assert!(
        contexts.iter().any(|c| c.contains("KeyedRow")),
        "{contexts:?}"
    );
}
