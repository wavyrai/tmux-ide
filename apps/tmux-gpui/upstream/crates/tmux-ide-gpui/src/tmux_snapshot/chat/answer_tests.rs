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

/// The card on screen has been there long enough to read.
fn read(cx: &mut VisualTestContext) {
    cx.executor().advance_clock(in_view::READ);
}

fn focus_box(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        let field = chat_of(view, cx).read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    });
    draw(cx);
}

/// The wheel over the chat: up for more than nothing.
fn scroll(cx: &mut VisualTestContext, by: f32) {
    let position = cx.debug_bounds("chat-pane").unwrap().center();
    cx.simulate_event(ScrollWheelEvent {
        position,
        delta: ScrollDelta::Pixels(point(px(0.), px(by))),
        ..Default::default()
    });
    draw(cx);
    draw(cx);
}

/// A chat too long for its pane, following its end, where a request waits.
fn ask_in_a_long_chat(view: &Entity<SnapshotView>, lane: &FakeLane, cx: &mut VisualTestContext) {
    lane.edit(|chat| {
        chat.items = (1..=60).map(|id| user(id, "hello")).collect();
        chat.items.push(asks(61, "p61"));
        chat.status = Some(status("waiting"));
    });
    tick(view, cx);
    draw(cx);
    draw(cx);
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
        focus_box(&view, cx);
    }
    for (id, key, answer) in [(3, "cmd-enter", "yes"), (5, "cmd-backspace", "no")] {
        ask(&view, &lane, cx, id);
        read(cx);
        cx.simulate_keystrokes(key);
        assert_eq!(answers(&lane), [answer], "{key}");
        repeat(cx, key);
        ask(&view, &lane, cx, id + 1);
        for _ in 0..3 {
            repeat(cx, key);
            read(cx);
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
    focus_box(&view, cx);
    cx.simulate_input("use pnpm");
    lane.sent();
    repeat(cx, "enter");
    assert!(lane.sent().is_empty(), "with no request waiting either");
    ask(&view, &lane, cx, 3);
    read(cx);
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
    read(cx);
    lane.edit(|chat| {
        chat.items.truncate(2);
        chat.items.push(asks(4, "p4"));
    });
    cx.simulate_keystrokes("cmd-enter");
    assert!(answers(&lane).is_empty(), "p4 was never shown");
}

/// A key pressed before the card could be read does nothing, then or later,
/// and a message stays in the box. A click answers at once: it has to land
/// on the card.
#[gpui::test]
fn a_key_answers_only_once_the_card_could_be_read(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    for (id, in_box, key, answer) in [
        (3, false, "cmd-enter", "yes"),
        (4, false, "cmd-backspace", "no"),
        (5, true, "cmd-enter", "yes"),
        (6, true, "cmd-backspace", "no"),
    ] {
        if in_box {
            focus_box(&view, cx);
        }
        ask(&view, &lane, cx, id);
        cx.simulate_keystrokes(key);
        cx.executor()
            .advance_clock(in_view::READ - std::time::Duration::from_millis(1));
        cx.simulate_keystrokes(key);
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(1));
        draw(cx);
        assert!(answers(&lane).is_empty(), "{key}, in the box: {in_box}");
        cx.simulate_keystrokes(key);
        assert_eq!(answers(&lane), [answer], "{key}, in the box: {in_box}");
    }
    cx.simulate_input("use pnpm");
    ask(&view, &lane, cx, 7);
    lane.sent();
    cx.simulate_keystrokes("enter");
    assert!(lane.sent().is_empty());
    let draft = cx.update(|_, cx| {
        chat_of(&view, cx)
            .read(cx)
            .field()
            .read(cx)
            .content()
            .to_string()
    });
    assert_eq!(draft, "use pnpm");
    read(cx);
    cx.simulate_keystrokes("enter");
    assert_eq!(lane.sent().len(), 1);
    ask(&view, &lane, cx, 8);
    let allow = cx.debug_bounds("chat-permission-allow").unwrap().center();
    cx.simulate_click(allow, Modifiers::none());
    assert_eq!(answers(&lane), ["yes"], "a click does not wait");
}

/// A key on a card that is out of view, or shows no more than its edge,
/// brings it into view and answers nothing; the wait starts again there.
#[gpui::test]
fn a_key_brings_a_card_out_of_view_back_first(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    ask_in_a_long_chat(&view, &lane, cx);
    let card = |cx: &mut VisualTestContext| cx.debug_bounds("chat-permission");
    let there = card(cx).expect("the card is in view");
    for by in [100_000., f32::from(there.size.height)] {
        read(cx);
        scroll(cx, by);
        assert_ne!(card(cx), Some(there), "it moved");
        read(cx);
        cx.simulate_keystrokes("cmd-enter");
        draw(cx);
        assert_eq!(card(cx), Some(there), "it is back");
        cx.simulate_keystrokes("cmd-enter");
        assert!(answers(&lane).is_empty(), "scrolled by {by}");
    }
    read(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(answers(&lane), ["yes"]);
}

/// Time in view counts only without a break: not when the card was scrolled
/// away, nor when the window showed something else.
#[gpui::test]
fn a_card_that_left_the_screen_starts_its_wait_again(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    ask_in_a_long_chat(&view, &lane, cx);
    read(cx);
    scroll(cx, 100_000.);
    scroll(cx, -100_000.);
    cx.simulate_keystrokes("cmd-enter");
    assert!(answers(&lane).is_empty(), "after a scroll");
    read(cx);
    for surface in [browser::Surface::Home, browser::Surface::Workspace] {
        view.update(cx, |view, cx| {
            view.browser_state.surface = surface;
            cx.notify();
        });
        draw(cx);
        draw(cx);
        let shown = cx.debug_bounds("chat-permission").is_some();
        assert_eq!(shown, surface == browser::Surface::Workspace);
    }
    cx.simulate_keystrokes("cmd-enter");
    assert!(answers(&lane).is_empty(), "after Home");
    read(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(answers(&lane), ["yes"]);
}

/// Every chat numbers its requests from 1, and a pane can go from one chat to
/// another. A request with the number of the one before it, in another chat,
/// is a new one: not answered from the old card, nor before its own was read.
#[gpui::test]
fn a_request_in_another_chat_is_another_request(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    ask(&view, &lane, cx, 3);
    read(cx);
    let other = ChatId::try_from("chat_window0002".to_owned()).unwrap();
    // It is known before the pane is brought up to date.
    lane.follow(other.clone());
    {
        let mut fake = lane.0.borrow_mut();
        let chat = fake.chats.get_mut(&other).unwrap();
        chat.items = vec![user(1, "hello"), asks(3, "p3")];
        chat.status = Some(status("waiting"));
        chat.link = ChatLink::Live;
    }
    view.update(cx, |view, cx| {
        view.browser_state.chat_panes.insert(
            "pane-a".into(),
            ChatBadge {
                chat_id: other.clone(),
                harness: ChatHarness::ClaudeCode,
            },
        );
        cx.notify();
    });
    draw(cx);
    cx.simulate_keystrokes("cmd-enter");
    cx.simulate_keystrokes("cmd-backspace");
    let allow = cx.debug_bounds("chat-permission-allow").unwrap().center();
    cx.simulate_click(allow, Modifiers::none());
    assert!(answers(&lane).is_empty(), "the old chat's card is showing");
    tick(&view, cx);
    draw(cx);
    draw(cx);
    cx.simulate_keystrokes("cmd-enter");
    cx.simulate_keystrokes("cmd-backspace");
    assert!(answers(&lane).is_empty(), "the new card was not read yet");
    read(cx);
    cx.simulate_keystrokes("cmd-enter");
    let sent = lane.0.borrow_mut().sent.pop();
    assert!(
        matches!(&sent, Some((chat, ChatCommand::Answer { .. })) if *chat == other),
        "{sent:?}"
    );
}

/// What can lie over a chat.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Over {
    Picker,
    PaneActions,
    PaneClose,
    Address,
    NewSession,
    About,
}

fn web_page() -> herdr_client::tmux_daemon::BrowserState {
    herdr_client::tmux_daemon::BrowserState {
        version: 1,
        instance: "12345678-1234-4234-8234-123456789abc".into(),
        pane: "%3".into(),
        tab: 1,
        revision: 1,
        enabled: true,
        url: "https://example.com".into(),
        title: "Example".into(),
        loading: false,
        can_go_back: false,
        can_go_forward: false,
    }
}

fn lay(over: Over, view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    view.browser_state.pane_actions = Some(browser::PaneActions {
        token: "312b2c16-a13d-4411-82e5-1fdb58adab92".into(),
        id: "pane-a".into(),
        zoomed: false,
    });
    match over {
        Over::Picker => view.open_picker(window, cx),
        Over::PaneActions => view.open_pane_actions(window, cx),
        Over::PaneClose => {
            let target =
                crate::tmux_snapshot::pane_actions::Target::capture(&view.browser_state).unwrap();
            view.begin_pane_close(target, window, cx);
        }
        Over::Address => {
            view.browser_state
                .browser_controls
                .insert("pane-b".into(), web_page());
            view.open_browser_address("pane-b".into(), window, cx);
            view.browser_state.browser_controls.clear();
        }
        Over::NewSession => {
            let state = view.browser_state.clone();
            view.browser_state.surface = browser::Surface::Home;
            view.browser_state.home_phase = browser::HomePhase::Live;
            view.browser_state.create_session = Some(browser::CreateSession {
                phase: browser::CreatePhase::Idle,
                error: None,
                revision: 0,
            });
            view.open_new_session(view.browser_request, window, cx);
            view.browser_state = state;
        }
        Over::About => view.open_about(window, cx),
    }
}

/// How many overlays are open.
fn lying(view: &SnapshotView) -> usize {
    [
        view.picker.is_some(),
        view.pane_actions.is_some(),
        view.pane_close.is_some(),
        view.browser_address.is_some(),
        view.new_session.is_some(),
        view.about.is_some(),
    ]
    .into_iter()
    .filter(|open| *open)
    .count()
}

/// Closes them all, and gives the keyboard back to the selected pane.
fn lift(view: &mut SnapshotView, window: &mut Window, cx: &mut Context<SnapshotView>) {
    (view.picker, view.pane_actions, view.pane_close) = (None, None, None);
    (view.browser_address, view.new_session, view.about) = (None, None, None);
    let focus = view.terminal_focus.clone();
    window.focus(&focus, cx);
    cx.notify();
}

/// A card under something the user opened is not read: its wait starts when
/// that has closed.
#[gpui::test]
fn time_under_an_overlay_does_not_count(cx: &mut TestAppContext) {
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    for (id, over) in [
        (3, Over::Picker),
        (4, Over::PaneActions),
        (5, Over::PaneClose),
        (6, Over::Address),
        (7, Over::NewSession),
        (8, Over::About),
    ] {
        ask(&view, &lane, cx, id);
        cx.update(|window, cx| view.update(cx, |view, cx| lay(over, view, window, cx)));
        draw(cx);
        assert_eq!(view.read_with(cx, |view, _| lying(view)), 1, "{over:?}");
        read(cx);
        cx.update(|window, cx| view.update(cx, |view, cx| lift(view, window, cx)));
        draw(cx);
        cx.simulate_keystrokes("cmd-enter");
        assert!(answers(&lane).is_empty(), "{over:?} was open until now");
        read(cx);
        cx.simulate_keystrokes("cmd-enter");
        assert_eq!(answers(&lane), ["yes"], "after {over:?}");
    }
}

/// What's new is due until someone closes it on Home; a request in a chat
/// is answered by key all the same.
#[gpui::test]
fn whats_new_on_home_never_stops_an_answer(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::welcome::whats_new;
    let mut open = open(cx, true);
    live(&mut open);
    let Open { view, lane, cx, .. } = open;
    view.update(cx, |view, _| {
        (view.welcome.ready, view.welcome.welcomed) = (true, true);
        (view.welcome.open, view.welcome.whats_new_seen) = (false, None);
        view.welcome.version = Some(whats_new::RELEASES[0].0.into());
        assert!(whats_new::due(&view.welcome).is_some());
    });
    ask(&view, &lane, cx, 3);
    assert!(cx.debug_bounds("whats-new").is_none(), "it is on Home only");
    read(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(answers(&lane), ["yes"]);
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
    read(cx);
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
