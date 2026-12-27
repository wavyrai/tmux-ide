//! A permission answered by keys, through the whole window.
use super::*;
use core::prelude::v1::test;

fn asks(id: u64, key: &str) -> ChatItem {
    item(
        json!({"id": format!("i{id}"), "revision": 1, "seq": id, "turn": 1, "type": "permission",
        "key": key, "toolCallId": null, "title": "Run ls", "detail": "ls",
        "options": [{"optionId": "yes", "name": "Allow once", "kind": "allow_once"},
                    {"optionId": "for-good", "name": "Yes, always", "kind": "allow_always"},
                    {"optionId": "no", "name": "Reject", "kind": "reject_once"}],
        "state": {"status": "pending"}}),
    )
}

/// The answers sent since the last look.
fn answers(lane: &FakeLane) -> Vec<String> {
    lane.sent()
        .into_iter()
        .filter_map(|command| match command {
            ChatCommand::Answer { option_id, .. } => Some(option_id),
            _ => None,
        })
        .collect()
}

/// A request waits, on screen, in place of any earlier one.
fn ask(view: &Entity<SnapshotView>, lane: &FakeLane, cx: &mut VisualTestContext, id: u64) {
    lane.edit(|chat| {
        chat.items.truncate(2);
        chat.items.push(asks(id, &format!("p{id}")));
        chat.status = Some(status("waiting"));
    });
    tick(view, cx);
    draw(cx);
    draw(cx);
}

/// A key held down: one more repeat of it.
fn repeat(cx: &mut VisualTestContext, key: &str) {
    cx.simulate_event(KeyDownEvent {
        keystroke: Keystroke::parse(key).unwrap(),
        is_held: true,
        prefer_character_input: false,
        layout: None,
    });
}

/// A key held from one request into the next answers only the first; let go
/// and pressed again, it answers the second.
#[gpui::test]
fn a_held_key_never_answers_the_next_request(cx: &mut TestAppContext) {
    hold_into_the_next_request(cx, false);
}

/// The message box hears keys as actions, which do not say they are held.
#[gpui::test]
fn a_held_key_in_the_message_box_never_answers_the_next_request(cx: &mut TestAppContext) {
    hold_into_the_next_request(cx, true);
}

fn hold_into_the_next_request(cx: &mut TestAppContext, in_box: bool) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    if in_box {
        cx.update(|window, cx| {
            let field = chat_of(&view, cx).read(cx).field().clone();
            window.focus(&field.focus_handle(cx), cx);
        });
        draw(cx);
    }
    for (id, key, answer) in [(3, "cmd-enter", "yes"), (5, "cmd-backspace", "no")] {
        ask(&view, &lane, cx, id);
        cx.simulate_keystrokes(key);
        assert_eq!(answers(&lane), [answer], "{key}");
        repeat(cx, key);
        ask(&view, &lane, cx, id + 1);
        for _ in 0..3 {
            repeat(cx, key);
        }
        assert!(answers(&lane).is_empty(), "{key} was still held");
        cx.simulate_event(KeyUpEvent {
            keystroke: Keystroke::parse(key).unwrap(),
            layout: None,
        });
        cx.simulate_keystrokes(key);
        assert_eq!(answers(&lane), [answer], "{key}, pressed again");
    }
}

/// A message sent while a request waits denies it, so a held Return sends
/// nothing either.
#[gpui::test]
fn a_held_return_never_sends_a_message_that_denies(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    cx.update(|window, cx| {
        let field = chat_of(&view, cx).read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    });
    draw(cx);
    cx.simulate_input("use pnpm");
    ask(&view, &lane, cx, 3);
    lane.sent();
    repeat(cx, "enter");
    assert!(lane.sent().is_empty());
    cx.simulate_keystrokes("enter");
    assert_eq!(lane.sent().len(), 1);
}

/// The pane still shows one request when another takes its place in the
/// store: a press then answers neither.
#[gpui::test]
fn an_answer_goes_only_to_the_request_on_the_card(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    ask(&view, &lane, cx, 3);
    lane.edit(|chat| {
        chat.items.truncate(2);
        chat.items.push(asks(4, "p4"));
    });
    cx.simulate_keystrokes("cmd-enter");
    assert!(answers(&lane).is_empty(), "p4 was never shown");
    tick(&view, cx);
    draw(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(answers(&lane), ["yes"]);
}

/// A request that arrives below what the user scrolled up to read is
/// answered only once its card has been drawn.
#[gpui::test]
fn a_request_out_of_view_is_not_answered(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    lane.edit(|chat| {
        chat.items = (1..=60).map(|id| user(id, "hello")).collect();
    });
    tick(&view, cx);
    draw(cx);
    draw(cx);
    let scroll = |cx: &mut VisualTestContext, by: f32| {
        let position = cx.debug_bounds("chat-pane").unwrap().center();
        cx.simulate_event(ScrollWheelEvent {
            position,
            delta: ScrollDelta::Pixels(point(px(0.), px(by))),
            ..Default::default()
        });
        draw(cx);
        draw(cx);
    };
    scroll(cx, 100_000.);
    lane.edit(|chat| {
        chat.items.push(asks(61, "p61"));
        chat.status = Some(status("waiting"));
    });
    tick(&view, cx);
    draw(cx);
    draw(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert!(answers(&lane).is_empty(), "its card was never drawn");
    scroll(cx, -100_000.);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(answers(&lane), ["yes"]);
}
