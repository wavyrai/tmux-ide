//! The pane in a test window: its main button, the permission keys, the
//! 620 px fold and picture paste.
use crate::chat_kit::{
    composer, fixtures, in_view,
    model::{Answer, Asked, SendKind, ViewModel},
    pane::ChatPane,
    pane::Event,
};
use core::prelude::v1::test;
use gpui::*;
use herdr_client::tmux_daemon::SavingReason;
use std::{cell::RefCell, rc::Rc};

type Events = Rc<RefCell<Vec<Event>>>;

/// A pane on `vm` in a window `width` wide, its field focused, and the
/// events it sends.
fn open(
    cx: &mut TestAppContext,
    vm: ViewModel,
    width: f32,
) -> (Entity<ChatPane>, Events, &mut VisualTestContext) {
    cx.update(crate::chat_kit::style::install_theme);
    let (pane, cx) = cx.add_window_view(|_, cx| ChatPane::new(vm, cx));
    cx.simulate_resize(size(px(width), px(800.)));
    draw(cx);
    let events: Events = Rc::default();
    let sink = events.clone();
    cx.update(|window, cx| {
        cx.subscribe(&pane, move |_, event: &Event, _| {
            sink.borrow_mut().push(event.clone())
        })
        .detach();
        let field = pane.read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    });
    draw(cx);
    let focused = cx.update(|window, cx| {
        let field = pane.read(cx).field().clone();
        field.focus_handle(cx).is_focused(window)
    });
    assert!(focused, "the composer's field has the keys");
    cx.executor().advance_clock(in_view::READ);
    (pane, events, cx)
}

/// Two frames: the second sees what the first measured.
fn draw(cx: &mut VisualTestContext) {
    for _ in 0..2 {
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
    }
}

fn shown(cx: &mut VisualTestContext, selector: &'static str) -> bool {
    cx.debug_bounds(selector).is_some()
}

fn text(pane: &Entity<ChatPane>, cx: &mut VisualTestContext) -> String {
    cx.update(|_, cx| pane.read(cx).field().read(cx).content().to_string())
}

#[gpui::test]
fn stop_becomes_a_send_that_steers_once_there_is_a_draft(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(1), 700.);
    assert!(shown(cx, "chat-primary-stop"));
    cx.simulate_keystrokes("escape");
    assert_eq!(events.borrow().as_slice(), [Event::Stop]);
    cx.simulate_input("try the snapshot path");
    draw(cx);
    assert!(!shown(cx, "chat-primary-stop"));
    assert!(shown(cx, "chat-primary-send-ready"));
    cx.simulate_keystrokes("enter");
    assert_eq!(
        events.borrow().last(),
        Some(&Event::Send {
            text: "try the snapshot path".into(),
            images: Vec::new(),
            kind: SendKind::Steer,
        })
    );
    assert_eq!(text(&pane, cx), "");
}

#[gpui::test]
fn shift_return_is_a_new_line_and_return_sends(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(1), 700.);
    cx.simulate_input("one");
    cx.simulate_keystrokes("shift-enter");
    cx.simulate_input("two");
    assert_eq!(text(&pane, cx), "one\ntwo");
    assert!(events.borrow().is_empty());
}

#[gpui::test]
fn an_interrupted_chat_offers_resume_and_a_message_resumes_it(cx: &mut TestAppContext) {
    let (_, events, cx) = open(cx, fixtures::state(3), 700.);
    assert!(shown(cx, "chat-primary-resume"));
    cx.simulate_input("carry on");
    draw(cx);
    assert!(!shown(cx, "chat-primary-resume"));
    cx.simulate_keystrokes("enter");
    assert!(matches!(
        events.borrow().last(),
        Some(Event::Send {
            kind: SendKind::Resume,
            ..
        })
    ));
}

#[gpui::test]
fn cmd_return_allows_and_cmd_backspace_denies_from_the_composer(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(2), 700.);
    assert!(shown(cx, "chat-permission"));
    cx.simulate_input("half a thought");
    assert_eq!(text(&pane, cx), "half a thought");
    cx.simulate_keystrokes("cmd-backspace");
    // The field keeps its draft: the key went to the permission.
    assert_eq!(text(&pane, cx), "half a thought");
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        events.borrow().as_slice(),
        [
            Event::Answer(Asked::default(), Answer::Deny),
            Event::Answer(Asked::default(), Answer::Allow)
        ]
    );
}

/// A card far taller than its pane never shows half of itself: filling the
/// room it has is enough for a key.
#[gpui::test]
fn a_card_taller_than_the_pane_is_still_answered_by_key(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(2);
    vm.permission.as_mut().unwrap().body = "rm -rf build\n".repeat(200);
    let (pane, events, cx) = open(cx, vm, 700.);
    cx.simulate_resize(size(px(700.), px(220.)));
    draw(cx);
    let card = cx.debug_bounds("chat-permission").unwrap().size.height;
    let room = cx.update(|_, cx| pane.read(cx).shown()).size.height;
    assert!(card > room * 2., "{card} in {room}");
    cx.executor().advance_clock(in_view::READ);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        events.borrow().as_slice(),
        [Event::Answer(Asked::default(), Answer::Allow)]
    );
}

/// In a low pane the title alone can fill half the room. A key answers only
/// once 80 points of the card's start are in view.
#[gpui::test]
fn a_card_that_shows_only_its_title_is_not_read(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(2);
    vm.permission.as_mut().unwrap().body = "rm -rf build\n".repeat(200);
    for (shown, answers) in [(px(70.), 0), (px(90.), 1)] {
        let mut cx = cx.clone();
        let (pane, events, cx) = open(&mut cx, vm.clone(), 700.);
        let room = |cx: &mut VisualTestContext| cx.update(|_, cx| pane.read(cx).shown());
        let other = f32::from(px(800.) - room(cx).size.height);
        cx.simulate_resize(size(px(700.), px(other + 130.)));
        draw(cx);
        let mut next = vm.clone();
        next.permission.as_mut().unwrap().key.number = 1;
        cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(next, cx)));
        draw(cx);
        let room = room(cx);
        let start = |cx: &mut VisualTestContext| cx.debug_bounds("chat-permission").unwrap().top();
        assert!(room.size.height < px(140.), "{room:?}: 70 is half of it");
        let by = room.bottom() - shown - start(cx);
        assert!(by > px(0.));
        cx.simulate_event(ScrollWheelEvent {
            position: room.center(),
            delta: ScrollDelta::Pixels(point(px(0.), by)),
            ..Default::default()
        });
        draw(cx);
        assert_eq!(room.bottom() - start(cx), shown);
        cx.executor().advance_clock(in_view::READ);
        cx.simulate_keystrokes("cmd-enter");
        assert_eq!(events.borrow().len(), answers, "{shown} in view");
    }
}

/// The agent's menu of a narrow pane can lie over the card, and stays until
/// its button is clicked again: a card under it is not read, and its time
/// starts over once the menu is gone.
#[gpui::test]
fn a_card_under_the_compact_agent_menu_is_not_read(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(1), 560.);
    cx.simulate_resize(size(px(560.), px(300.)));
    draw(cx);
    let button = cx.debug_bounds("chat-meta-compact").unwrap().center();
    cx.simulate_click(button, Modifiers::none());
    cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(fixtures::state(2), cx)));
    draw(cx);
    let menu = cx.debug_bounds("chat-meta-menu-open").unwrap();
    let title = cx.debug_bounds("chat-permission-title").unwrap();
    assert!(menu.intersects(&title), "{menu:?} over {title:?}");
    for key in ["cmd-enter", "cmd-backspace"] {
        cx.executor().advance_clock(in_view::READ);
        cx.simulate_keystrokes(key);
        draw(cx);
        assert!(events.borrow().is_empty(), "{key}: {:?}", events.borrow());
    }
    cx.simulate_click(button, Modifiers::none());
    draw(cx);
    assert!(!shown(cx, "chat-meta-menu-open"));
    cx.simulate_keystrokes("cmd-enter");
    assert!(events.borrow().is_empty(), "only now in view");
    cx.executor().advance_clock(in_view::READ);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        events.borrow().as_slice(),
        [Event::Answer(Asked::default(), Answer::Allow)]
    );
}

/// The end of a tall card says nothing of the command: a key answers there
/// only if the start was in view long enough before, and else goes to it.
#[gpui::test]
fn the_end_of_a_tall_card_is_not_enough_for_a_key(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(2);
    vm.permission.as_mut().unwrap().body = "rm -rf build\n".repeat(200);
    let (pane, events, cx) = open(cx, vm.clone(), 700.);
    cx.simulate_resize(size(px(700.), px(280.)));
    draw(cx);
    vm.permission.as_mut().unwrap().key.number = 1;
    cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm, cx)));
    draw(cx);
    let top = |cx: &mut VisualTestContext| cx.debug_bounds("chat-permission").unwrap().top();
    let start = top(cx);
    let to_end = |cx: &mut VisualTestContext| {
        let position = cx.debug_bounds("chat-permission-title").unwrap().center();
        cx.simulate_event(ScrollWheelEvent {
            position,
            delta: ScrollDelta::Pixels(point(px(0.), px(-1000.))),
            ..Default::default()
        });
        draw(cx);
        assert!(top(cx) < start, "only the end is in view");
    };
    to_end(cx);
    cx.executor().advance_clock(in_view::READ);
    cx.simulate_keystrokes("cmd-enter");
    draw(cx);
    assert!(events.borrow().is_empty(), "{:?}", events.borrow());
    assert_eq!(top(cx), start, "the start is back");
    cx.executor().advance_clock(in_view::READ);
    to_end(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(events.borrow().len(), 1, "read, then scrolled to its end");
}

#[gpui::test]
fn always_allow_ticked_makes_cmd_return_an_always(cx: &mut TestAppContext) {
    let (_, events, cx) = open(cx, fixtures::state(2), 700.);
    let always = cx.debug_bounds("chat-permission-always").unwrap();
    cx.simulate_click(always.center(), Modifiers::none());
    draw(cx);
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        events.borrow().as_slice(),
        [Event::Answer(Asked::default(), Answer::AllowAlways)]
    );
}

#[gpui::test]
fn a_message_while_a_permission_waits_is_sent_as_deny_and_redirect(cx: &mut TestAppContext) {
    let (_, events, cx) = open(cx, fixtures::state(2), 700.);
    // The turn is paused on the user: a dead Send, not Stop, and Esc stops
    // nothing.
    assert!(shown(cx, "chat-primary-send"));
    assert!(!shown(cx, "chat-primary-stop"));
    cx.simulate_keystrokes("escape");
    assert!(events.borrow().is_empty(), "{:?}", events.borrow());
    cx.simulate_input("use pnpm instead");
    draw(cx);
    assert!(shown(cx, "chat-primary-send-ready"));
    cx.simulate_keystrokes("enter");
    assert!(matches!(
        events.borrow().last(),
        Some(Event::Send {
            kind: SendKind::DenyAndRedirect,
            ..
        })
    ));
}

#[gpui::test]
fn while_away_the_keys_answer_nothing_and_nothing_sends(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(4), 700.);
    assert!(shown(cx, "chat-permission-away"));
    assert!(shown(cx, "chat-away-banner"));
    cx.simulate_input("hello there");
    cx.simulate_keystrokes("cmd-enter");
    cx.simulate_keystrokes("enter");
    assert!(events.borrow().is_empty(), "{:?}", events.borrow());
    // With no permission to answer, Cmd+Backspace is the field's again.
    cx.simulate_keystrokes("cmd-backspace");
    assert_eq!(text(&pane, cx), "");
}

#[gpui::test]
fn without_a_permission_cmd_backspace_edits_the_draft(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(1), 700.);
    cx.simulate_input("delete me");
    cx.simulate_keystrokes("cmd-backspace");
    assert_eq!(text(&pane, cx), "");
    assert!(events.borrow().is_empty());
}

#[gpui::test]
fn the_meta_row_folds_into_a_menu_below_620_px(cx: &mut TestAppContext) {
    let (_, _, cx) = open(cx, fixtures::state(1), 700.);
    assert!(shown(cx, "chat-meta-full"));
    assert!(shown(cx, "chat-login"));
    assert!(!shown(cx, "chat-meta-compact"));
    cx.simulate_resize(size(px(560.), px(800.)));
    draw(cx);
    assert!(shown(cx, "chat-meta-compact"));
    assert!(!shown(cx, "chat-meta-full"));
    assert!(!shown(cx, "chat-login"));
    let trigger = cx.debug_bounds("chat-meta-compact").unwrap();
    cx.simulate_click(trigger.center(), Modifiers::none());
    draw(cx);
    assert!(shown(cx, "chat-meta-menu-open"));
    cx.simulate_resize(size(px(620.), px(800.)));
    draw(cx);
    assert!(shown(cx, "chat-meta-full"));
    assert!(!shown(cx, "chat-meta-menu-open"));
}

#[gpui::test]
fn a_pasted_picture_becomes_an_attachment_not_text(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(1), 700.);
    let png = {
        let mut bytes = Vec::new();
        image::RgbaImage::from_pixel(4, 4, image::Rgba([200, 40, 40, 255]))
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        bytes
    };
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem {
            entries: vec![ClipboardEntry::Image(Image::from_bytes(
                ImageFormat::Png,
                png,
            ))],
        })
    });
    cx.simulate_keystrokes("cmd-v");
    assert_eq!(text(&pane, cx), "");
    cx.simulate_keystrokes("enter");
    let events = events.borrow();
    if !composer::IMAGE_INPUT {
        // 2.9.30 takes no pictures (#900): the paste adds nothing to send.
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, Event::Send { .. })),
            "a picture paste was taken: {events:?}"
        );
        return;
    }
    let Some(Event::Send { images, text, .. }) = events.last() else {
        panic!("nothing sent: {events:?}");
    };
    assert_eq!(images.len(), 1);
    assert_eq!(text, "");
}

/// 2.9.30 shows no image button and no "Paste or drop images" hint, because
/// nothing sends a chat's pictures yet (owner decision, 3 Dec; #900).
#[gpui::test]
fn the_composer_shows_no_image_button_or_hint(cx: &mut TestAppContext) {
    // A permission waits and the draft is empty: the hint would be the paste
    // hint.
    let (_, _, cx) = open(cx, fixtures::state(2), 700.);
    let image_input = std::hint::black_box(composer::IMAGE_INPUT);
    assert!(
        !image_input,
        "2.9.30 ships with no picture input; #900 turns it on"
    );
    draw(cx);
    assert!(shown(cx, "chat-composer"));
    assert_eq!(shown(cx, "chat-attach"), composer::IMAGE_INPUT);
    assert_eq!(shown(cx, "chat-hint"), composer::IMAGE_INPUT);
}

#[gpui::test]
fn a_pasted_text_is_the_fields(cx: &mut TestAppContext) {
    let (pane, _, cx) = open(cx, fixtures::state(1), 700.);
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("plain words".into())));
    cx.simulate_keystrokes("cmd-v");
    assert_eq!(text(&pane, cx), "plain words");
}

#[gpui::test]
fn not_installed_shows_setup_and_check_again_and_no_composer(cx: &mut TestAppContext) {
    let (_, events, cx) = open(cx, fixtures::state(5), 700.);
    assert!(shown(cx, "chat-not-installed"));
    assert!(!shown(cx, "chat-composer"));
    let check = cx.debug_bounds("chat-check-again").unwrap();
    cx.simulate_click(check.center(), Modifiers::none());
    assert_eq!(events.borrow().as_slice(), [Event::CheckAgain]);
}

/// "Always allow" belongs to the request it was ticked on: a different
/// request, or the same one coming back after none, starts unticked.
#[gpui::test]
fn always_allow_is_unticked_for_the_next_permission(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::state(2), 700.);
    let tick = |cx: &mut VisualTestContext| {
        let always = cx.debug_bounds("chat-permission-always").unwrap();
        cx.simulate_click(always.center(), Modifiers::none());
        draw(cx);
    };
    let set = |cx: &mut VisualTestContext, vm: ViewModel| {
        cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm, cx)));
        draw(cx);
        cx.executor().advance_clock(in_view::READ);
    };
    tick(cx);
    let mut next = fixtures::state(2);
    if let Some(permission) = &mut next.permission {
        permission.body = "npm run build".into();
    }
    set(cx, next);
    cx.simulate_keystrokes("cmd-enter");
    tick(cx);
    set(
        cx,
        ViewModel {
            permission: None,
            ..fixtures::state(2)
        },
    );
    set(cx, fixtures::state(2));
    cx.simulate_keystrokes("cmd-enter");
    assert_eq!(
        events.borrow().as_slice(),
        [
            Event::Answer(Asked::default(), Answer::Allow),
            Event::Answer(Asked::default(), Answer::Allow)
        ]
    );
}

/// The line stands between the header and the transcript while the history
/// isn't saved, and takes nothing from the keyboard.
#[gpui::test]
fn an_unsaved_history_shows_one_line_until_it_is_saved(cx: &mut TestAppContext) {
    let (pane, events, cx) = open(cx, fixtures::unsaved(SavingReason::DiskFull), 700.);
    let line = cx.debug_bounds("chat-unsaved").expect("the line");
    assert!(line.top() >= cx.debug_bounds("chat-meta-full").unwrap().bottom());
    assert!(line.bottom() < cx.debug_bounds("chat-composer").unwrap().top());
    assert!(!shown(cx, "chat-unsaved-folder"), "a full disk names none");
    cx.simulate_click(line.center(), Modifiers::default());
    cx.simulate_input("go on");
    assert_eq!(text(&pane, cx), "go on");
    assert!(events.borrow().is_empty());
    pane.update(cx, |pane, cx| pane.set_view_model(fixtures::state(1), cx));
    draw(cx);
    assert!(!shown(cx, "chat-unsaved"));
}

#[gpui::test]
fn the_folder_shows_where_there_is_room(cx: &mut TestAppContext) {
    for (width, room) in [(700., true), (400., false)] {
        let mut cx = cx.clone();
        let (_, _, cx) = open(&mut cx, fixtures::unsaved(SavingReason::NotAllowed), width);
        assert!(shown(cx, "chat-unsaved-reason"), "{width}");
        assert_eq!(shown(cx, "chat-unsaved-folder"), room, "{width}");
    }
}

/// VoiceOver reads a live node by its value, when it appears or changes: one
/// node with the same words on each frame is read once.
#[gpui::test]
fn voice_over_gets_the_line_as_one_live_node(cx: &mut TestAppContext) {
    let (pane, _, cx) = open(cx, fixtures::unsaved(SavingReason::DiskFull), 700.);
    let mut node = || {
        cx.update(|window, cx| {
            window.set_a11y_active_for_test(true);
            window.draw(cx).clear(cx);
            window.debug_a11y_tree_json().unwrap()
        })
    };
    let words = "This chat's history isn't being saved. The disk is full. Free some space and saving continues by itself.";
    let first = node();
    assert_eq!(first.matches(words).count(), 1, "{first}");
    assert_eq!(node().matches(words).count(), 1);
    pane.update(cx, |pane, cx| pane.set_view_model(fixtures::state(1), cx));
    let after = cx.update(|window, cx| {
        window.draw(cx).clear(cx);
        window.debug_a11y_tree_json().unwrap()
    });
    assert!(!after.contains("history isn't being saved"));
}
