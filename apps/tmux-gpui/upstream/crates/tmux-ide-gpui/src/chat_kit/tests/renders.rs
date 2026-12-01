//! Render counts: a streaming token renders the row it lands in and no other
//! (#865 top risk 1). Each row is an isolated cached view in the pane's list.
use crate::chat_kit::{
    fixtures,
    model::{Item, ViewModel},
    pane::ChatPane,
};
use core::prelude::v1::test;
use gpui::*;

fn open(cx: &mut TestAppContext, vm: ViewModel) -> (Entity<ChatPane>, &mut VisualTestContext) {
    // The caret's blink would render the live row on its own clock.
    cx.update(|cx| {
        cx.set_reduce_motion(true);
        crate::chat_kit::style::install_theme(cx);
    });
    // The app's root caches the window's view, so the pane renders under a
    // cached ancestor; a row that is only `cached` would render with it.
    let (host, cx) =
        cx.add_window_view(|window, cx| Host(cx.new(|cx| ChatPane::new(vm, window, cx))));
    let pane = cx.update(|_, cx| host.read(cx).0.clone());
    cx.simulate_resize(size(px(700.), px(800.)));
    settle(cx);
    (pane, cx)
}

/// The window's root, caching the pane as `Root` caches `SnapshotView`.
struct Host(Entity<ChatPane>);
impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(
            self.0
                .clone()
                .cached(StyleRefinement::default().size_full()),
        )
    }
}

/// Frames until nothing is left to measure.
fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
    }
}

/// One frame after `change`.
fn frame(cx: &mut VisualTestContext, change: impl FnOnce(&mut Window, &mut App)) {
    cx.update(|window, cx| {
        change(window, cx);
        window.draw(cx).clear(cx);
    });
}

fn renders(pane: &Entity<ChatPane>, cx: &mut VisualTestContext) -> Vec<usize> {
    cx.update(|_, cx| {
        pane.read(cx)
            .rows()
            .iter()
            .map(|row| row.read(cx).renders)
            .collect()
    })
}

fn delta(before: &[usize], after: &[usize]) -> Vec<usize> {
    before.iter().zip(after).map(|(b, a)| a - b).collect()
}

fn live_row(vm: &ViewModel) -> usize {
    vm.items
        .iter()
        .rposition(|item| {
            matches!(
                item,
                Item::Assistant {
                    streaming: true,
                    ..
                }
            )
        })
        .unwrap()
}

#[gpui::test]
fn a_streaming_token_renders_only_the_live_row(cx: &mut TestAppContext) {
    let vm = fixtures::state(1);
    let live = live_row(&vm);
    let (pane, cx) = open(cx, vm);
    let before = renders(&pane, cx);
    assert!(before.iter().all(|&n| n > 0), "every row drew: {before:?}");
    // A short token that ends the line it is on: the row keeps its height.
    frame(cx, |_, cx| {
        pane.update(cx, |pane, cx| pane.append_text(live, " gap", cx))
    });
    let after = renders(&pane, cx);
    let mut expected = vec![0; after.len()];
    expected[live] = 1;
    assert_eq!(delta(&before, &after), expected);
}

/// A token that wraps the live row onto a new line moves the rows above it
/// up the list, and GPUI renders a cached view again when its bounds move:
/// once when the list lays out the new height, and once when it follows the
/// tail to it. So the rows above render at most twice per line the live row
/// grows, never per token.
#[gpui::test]
fn rows_above_render_only_when_the_live_row_grows_a_line(cx: &mut TestAppContext) {
    let vm = fixtures::state(1);
    let live = live_row(&vm);
    let (pane, cx) = open(cx, vm);
    let height = cx.update(|_, cx| pane.read(cx).rows()[live].read(cx).height());
    let before = renders(&pane, cx);
    let mut lines = 0;
    let tokens =
        " over the cap takes that path, and the order of the events changes".split_inclusive(' ');
    let mut count = 0;
    for token in tokens {
        let was = height.get();
        frame(cx, |_, cx| {
            pane.update(cx, |pane, cx| pane.append_text(live, token, cx))
        });
        // The frame after a growth lays the list out at the new height.
        if height.get() != was {
            lines += 1;
            frame(cx, |_, _| {});
        }
        count += 1;
    }
    let after = renders(&pane, cx);
    assert!(lines > 0, "the tokens never wrapped");
    assert!(count > 2 * lines, "{count} tokens, {lines} lines");
    for (at, n) in delta(&before, &after).into_iter().enumerate() {
        match at == live {
            true => assert!(n >= count, "live row rendered {n} times for {count} tokens"),
            false => assert!(
                n <= 2 * lines,
                "row {at} rendered {n} times for {lines} new lines"
            ),
        }
    }
}

#[gpui::test]
fn typing_a_draft_renders_no_row(cx: &mut TestAppContext) {
    let (pane, cx) = open(cx, fixtures::state(1));
    cx.update(|window, cx| {
        let field = pane.read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    });
    // GPUI refreshes the whole window when input turns from pointer to keys,
    // once; what follows is the composer's own.
    cx.simulate_input("s");
    settle(cx);
    let before = renders(&pane, cx);
    cx.simulate_input("teer it");
    settle(cx);
    let after = renders(&pane, cx);
    assert_eq!(delta(&before, &after), vec![0; after.len()]);
}

#[gpui::test]
fn a_view_model_with_one_changed_item_renders_that_row(cx: &mut TestAppContext) {
    let vm = fixtures::state(1);
    let (pane, cx) = open(cx, vm.clone());
    let before = renders(&pane, cx);
    frame(cx, |_, cx| {
        pane.update(cx, |pane, cx| pane.set_view_model(vm.clone(), cx))
    });
    let same = renders(&pane, cx);
    assert_eq!(delta(&before, &same), vec![0; same.len()]);
    // The live tool call finishes.
    let mut next = vm.clone();
    let tool = next
        .items
        .iter()
        .rposition(|item| matches!(item, Item::Tools { .. }))
        .unwrap();
    if let Item::Tools { steps } = &mut next.items[tool] {
        steps[0].status = crate::chat_kit::model::StepStatus::Done;
        steps[0].detail = Some("20 of 20 runs".into());
    }
    frame(cx, |_, cx| {
        pane.update(cx, |pane, cx| pane.set_view_model(next, cx))
    });
    let after = renders(&pane, cx);
    let mut expected = vec![0; after.len()];
    expected[tool] = 1;
    assert_eq!(delta(&same, &after), expected);
}
