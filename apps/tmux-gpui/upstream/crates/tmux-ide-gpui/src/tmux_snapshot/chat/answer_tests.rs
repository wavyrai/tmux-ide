//! A permission answered through the whole window, and Increase Contrast.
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
/// and pressed again, it answers the second. From the terminal's focus and
/// from the message box, which hear keys in different ways.
#[gpui::test]
fn a_held_key_never_answers_the_next_request(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    let mut id = 3;
    for in_box in [false, true] {
        if in_box {
            cx.update(|window, cx| {
                let field = chat_of(&view, cx).read(cx).field().clone();
                window.focus(&field.focus_handle(cx), cx);
            });
            draw(cx);
        }
        for (key, answer) in [("cmd-enter", "yes"), ("cmd-backspace", "no")] {
            ask(&view, &lane, cx, id);
            cx.simulate_keystrokes(key);
            assert_eq!(answers(&lane), [answer], "{key}, in the box: {in_box}");
            repeat(cx, key);
            ask(&view, &lane, cx, id + 1);
            for _ in 0..3 {
                repeat(cx, key);
            }
            assert!(answers(&lane).is_empty(), "{key}, in the box: {in_box}");
            cx.simulate_event(KeyUpEvent {
                keystroke: Keystroke::parse(key).unwrap(),
                layout: None,
            });
            cx.simulate_keystrokes(key);
            assert_eq!(answers(&lane), [answer], "{key}, in the box: {in_box}");
            id += 2;
        }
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

/// Ticking the lasting answer and then denying allows nothing, by key and by
/// button, and the next request starts unticked.
#[gpui::test]
fn a_ticked_box_then_deny_allows_nothing(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    let click = |cx: &mut VisualTestContext, selector: &'static str| {
        let at = cx.debug_bounds(selector).unwrap().center();
        cx.simulate_click(at, Modifiers::none());
        draw(cx);
    };
    ask(&view, &lane, cx, 3);
    click(cx, "chat-permission-always");
    click(cx, "chat-permission-deny");
    assert_eq!(answers(&lane), ["no"]);
    ask(&view, &lane, cx, 4);
    click(cx, "chat-permission-always");
    cx.simulate_keystrokes("cmd-backspace");
    assert_eq!(answers(&lane), ["no"]);
    ask(&view, &lane, cx, 5);
    click(cx, "chat-permission-allow");
    assert_eq!(answers(&lane), ["yes"], "not for good");
}

/// macOS's Increase Contrast reaches the chat, both ways.
#[gpui::test]
fn increase_contrast_reaches_the_chat(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, cx, .. } = open;
    for on in [true, false] {
        view.update(cx, |view, cx| {
            view.chrome.force_contrast(on);
            cx.notify();
        });
        draw(cx);
        let outlined = cx.update(|_, cx| chat_of(&view, cx).read(cx).outlined());
        assert_eq!(outlined, on);
    }
}
