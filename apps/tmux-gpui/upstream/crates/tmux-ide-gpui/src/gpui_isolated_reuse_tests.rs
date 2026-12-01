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
