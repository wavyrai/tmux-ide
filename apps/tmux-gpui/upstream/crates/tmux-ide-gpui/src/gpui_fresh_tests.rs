//! The vendored GPUI's `ViewElement::fresh` and `Window::dirty_only_below`
//! (vendor/bezel-gpui, #865): an owner that draws an isolated child afresh
//! on the frames it was notified itself, and replays it on the frames only a
//! view inside it asked for.
#![allow(clippy::unwrap_used)]
use core::prelude::v1::test;
use gpui::*;
use std::{cell::Cell, rc::Rc};

/// A leaf that counts its renders.
struct Leaf(Rc<Cell<usize>>);
impl Render for Leaf {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.set(self.0.get() + 1);
        div().size_full()
    }
}

/// An owner with two isolated children: `canvas`, drawn afresh unless the
/// owner renders only for a view inside it, and `panel`, which notifies
/// itself. It records what `dirty_only_below` said on each of its renders.
struct Owner {
    canvas: Entity<Leaf>,
    panel: Entity<Leaf>,
    below: Rc<Cell<Option<bool>>>,
}
impl Render for Owner {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let below = window.dirty_only_below(cx.entity_id());
        self.below.set(Some(below));
        let style = || StyleRefinement::default().size_full();
        div()
            .size_full()
            .child(
                div()
                    .h(px(40.))
                    .child(self.canvas.clone().cached_isolated(style()).fresh(!below)),
            )
            .child(
                div()
                    .h(px(40.))
                    .child(self.panel.clone().cached_isolated(style())),
            )
    }
}

/// The window root caches the owner, as `Root` caches `SnapshotView`.
struct Top(Entity<Owner>);
impl Render for Top {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(
            self.0
                .clone()
                .cached(StyleRefinement::default().size_full()),
        )
    }
}

struct Fixture<'a> {
    owner: Entity<Owner>,
    panel: Entity<Leaf>,
    canvas_renders: Rc<Cell<usize>>,
    panel_renders: Rc<Cell<usize>>,
    below: Rc<Cell<Option<bool>>>,
    cx: &'a mut VisualTestContext,
}

fn open(cx: &mut TestAppContext) -> Fixture<'_> {
    let (canvas_renders, panel_renders) = (Rc::new(Cell::new(0)), Rc::new(Cell::new(0)));
    let below = Rc::new(Cell::new(None));
    let (c, p, b) = (canvas_renders.clone(), panel_renders.clone(), below.clone());
    let (top, cx) = cx.add_window_view(move |_, cx| {
        let canvas = cx.new(|_| Leaf(c));
        let panel = cx.new(|_| Leaf(p));
        Top(cx.new(|_| Owner {
            canvas,
            panel,
            below: b,
        }))
    });
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let owner = top.read_with(cx, |top, _| top.0.clone());
    let panel = owner.read_with(cx, |owner, _| owner.panel.clone());
    Fixture {
        owner,
        panel,
        canvas_renders,
        panel_renders,
        below,
        cx,
    }
}

impl Fixture<'_> {
    /// Renders of (canvas, panel) over one frame in which `change` happened.
    fn frame(&mut self, change: impl FnOnce(&mut Window, &mut App)) -> (usize, usize) {
        let before = (self.canvas_renders.get(), self.panel_renders.get());
        self.below.set(None);
        self.cx.update(|window, cx| {
            change(window, cx);
            window.draw(cx).clear(cx);
        });
        (
            self.canvas_renders.get() - before.0,
            self.panel_renders.get() - before.1,
        )
    }
}

#[gpui::test]
fn a_notify_inside_the_owner_replays_its_fresh_child(cx: &mut TestAppContext) {
    let mut f = open(cx);
    let panel = f.panel.clone();
    assert_eq!(
        f.frame(|_, cx| panel.update(cx, |_, cx| cx.notify())),
        (0, 1)
    );
    assert_eq!(
        f.below.get(),
        Some(true),
        "the owner rendered for its child"
    );
}

#[gpui::test]
fn a_notify_of_the_owner_draws_its_fresh_child_and_replays_the_other(cx: &mut TestAppContext) {
    let mut f = open(cx);
    let owner = f.owner.clone();
    assert_eq!(
        f.frame(|_, cx| owner.update(cx, |_, cx| cx.notify())),
        (1, 0)
    );
    assert_eq!(f.below.get(), Some(false));
    // Drawn afresh, its result is cached: the next frame replays it.
    let panel = f.panel.clone();
    assert_eq!(
        f.frame(|_, cx| panel.update(cx, |_, cx| cx.notify())),
        (0, 1)
    );
}

/// Both in one frame: the owner was notified itself, so it is not "only below".
#[gpui::test]
fn the_owner_and_its_child_notified_together_draw_both(cx: &mut TestAppContext) {
    let mut f = open(cx);
    let (owner, panel) = (f.owner.clone(), f.panel.clone());
    let renders = f.frame(|_, cx| {
        panel.update(cx, |_, cx| cx.notify());
        owner.update(cx, |_, cx| cx.notify());
    });
    assert_eq!(renders, (1, 1));
    assert_eq!(f.below.get(), Some(false));
}

/// A frame nothing asked for leaves both alone, and the owner unrendered.
#[gpui::test]
fn an_idle_frame_renders_nothing(cx: &mut TestAppContext) {
    let mut f = open(cx);
    assert_eq!(f.frame(|_, _| ()), (0, 0));
    assert_eq!(f.below.get(), None);
}

/// Outside a draw there is no frame to answer for.
#[gpui::test]
fn dirty_only_below_is_false_outside_a_draw(cx: &mut TestAppContext) {
    let f = open(cx);
    let (owner, panel) = (f.owner.clone(), f.panel.clone());
    f.cx.update(|window, cx| {
        panel.update(cx, |_, cx| cx.notify());
        assert!(!window.dirty_only_below(owner.entity_id()));
    });
}
