//! The playground's simulated chat, driven through the pane as a person
//! would: it streams, asks, takes the answer, steers, stops and resumes.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::chat_kit::in_view;
use core::prelude::v1::test;

fn open(cx: &mut TestAppContext) -> (Entity<Playground>, &mut VisualTestContext) {
    cx.update(|cx| {
        cx.set_reduce_motion(true);
        style::install_theme(cx);
    });
    let (playground, cx) = cx.add_window_view(Playground::new);
    cx.simulate_resize(size(px(800.), px(800.)));
    cx.update(|window, cx| {
        playground.update(cx, |p, cx| p.focus_composer(window, cx));
    });
    (playground, cx)
}

fn vm(playground: &Entity<Playground>, cx: &mut VisualTestContext) -> ViewModel {
    cx.update(|_, cx| playground.read(cx).vm.clone())
}

/// Runs the timer until `done` holds, or fails after a minute of ticks.
fn until(
    playground: &Entity<Playground>,
    cx: &mut VisualTestContext,
    done: impl Fn(&ViewModel) -> bool,
) {
    for _ in 0..900 {
        if done(&vm(playground, cx)) {
            return;
        }
        cx.executor().advance_clock(TICK);
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
    }
    panic!("never got there: {:?}", vm(playground, cx).items.last());
}

fn notices(vm: &ViewModel) -> Vec<String> {
    vm.items
        .iter()
        .filter_map(|item| match item {
            Item::Notice(notice) => Some(notice.text().to_owned()),
            _ => None,
        })
        .collect()
}

#[gpui::test]
fn the_demo_streams_edits_asks_and_finishes_once_allowed(cx: &mut TestAppContext) {
    let (playground, cx) = open(cx);
    until(&playground, cx, |vm| {
        vm.items.iter().any(
            |i| matches!(i, Item::Assistant { streaming: true, markdown } if !markdown.is_empty()),
        )
    });
    until(&playground, cx, |vm| vm.permission.is_some());
    let edited = vm(&playground, cx).items.iter().any(|item| {
        matches!(item, Item::Tools { steps } if steps.iter().any(|s| s.diff.is_some() && s.status == StepStatus::Done))
    });
    assert!(edited, "the edit landed with its diff");
    cx.executor().advance_clock(in_view::READ);
    cx.simulate_keystrokes("cmd-enter");
    until(&playground, cx, |vm| vm.turn == Turn::Idle);
    let vm = vm(&playground, cx);
    assert!(notices(&vm).contains(&"Allowed once".to_owned()));
    assert!(
        vm.items
            .iter()
            .any(|item| matches!(item, Item::Tools { steps }
        if steps.iter().any(|s| s.detail.as_deref() == Some("20 of 20 passed"))))
    );
}

#[gpui::test]
fn cmd_backspace_denies_and_the_turn_ends(cx: &mut TestAppContext) {
    let (playground, cx) = open(cx);
    until(&playground, cx, |vm| vm.permission.is_some());
    cx.executor().advance_clock(in_view::READ);
    cx.simulate_keystrokes("cmd-backspace");
    until(&playground, cx, |vm| vm.turn == Turn::Idle);
    assert!(notices(&vm(&playground, cx)).contains(&"Denied".to_owned()));
}

#[gpui::test]
fn typing_during_a_reply_steers_and_stop_ends_the_turn(cx: &mut TestAppContext) {
    let (playground, cx) = open(cx);
    until(&playground, cx, |vm| {
        vm.items.iter().any(
            |i| matches!(i, Item::Assistant { streaming: true, markdown } if !markdown.is_empty()),
        )
    });
    cx.simulate_input("look at the snapshot path");
    cx.simulate_keystrokes("enter");
    let steered = vm(&playground, cx);
    assert!(notices(&steered).iter().any(|n| n.starts_with("Steered")));
    assert!(steered.items.iter().any(
        |item| matches!(item, Item::User { text, .. } if text == "look at the snapshot path")
    ));
    until(&playground, cx, |vm| {
        vm.items
            .iter()
            .filter(|i| {
                matches!(
                    i,
                    Item::Assistant {
                        streaming: true,
                        ..
                    }
                )
            })
            .count()
            == 1
    });
    cx.simulate_keystrokes("escape");
    let stopped = vm(&playground, cx);
    assert_eq!(stopped.turn, Turn::Idle);
    assert!(notices(&stopped).contains(&"Stopped".to_owned()));
}

#[gpui::test]
fn after_a_daemon_restart_resume_carries_on(cx: &mut TestAppContext) {
    let (playground, cx) = open(cx);
    until(&playground, cx, |vm| !vm.items.is_empty());
    cx.simulate_keystrokes("cmd-r");
    assert_eq!(vm(&playground, cx).turn, Turn::Interrupted);
    let resume = cx.debug_bounds("chat-primary-resume");
    let resume = match resume {
        Some(bounds) => bounds,
        None => {
            cx.update(|window, cx| window.draw(cx).clear(cx));
            cx.debug_bounds("chat-primary-resume").unwrap()
        }
    };
    cx.simulate_click(resume.center(), Modifiers::none());
    until(&playground, cx, |vm| vm.turn == Turn::Idle);
    assert!(notices(&vm(&playground, cx)).contains(&"Chat resumed".to_owned()));
}

#[gpui::test]
fn the_keys_cycle_through_the_mockup_states(cx: &mut TestAppContext) {
    let (playground, cx) = open(cx);
    for (key, expect) in [("cmd-4", 4), ("cmd-5", 5), ("cmd-2", 2), ("cmd-0", 0)] {
        cx.simulate_keystrokes(key);
        assert_eq!(cx.update(|_, cx| playground.read(cx).state), expect);
    }
    cx.simulate_keystrokes("cmd-4");
    assert!(vm(&playground, cx).away());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let retry = cx.debug_bounds("chat-away-banner").unwrap();
    let _ = retry;
}
