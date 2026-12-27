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
    let ask = |cx: &mut VisualTestContext, id, key| {
        lane.edit(|chat| {
            chat.items.truncate(2);
            chat.items.push(asks(id, key));
            chat.status = Some(status("waiting"));
        });
        tick(&view, cx);
        draw(cx);
        draw(cx);
    };
    ask(cx, 3, "p1");
    click(cx, "chat-permission-always");
    click(cx, "chat-permission-deny");
    assert_eq!(answers(&lane), ["no"]);
    ask(cx, 4, "p2");
    click(cx, "chat-permission-always");
    cx.simulate_keystrokes("cmd-backspace");
    assert_eq!(answers(&lane), ["no"]);
    ask(cx, 5, "p3");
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
