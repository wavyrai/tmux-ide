//! #929: nothing in the chat pane passes the pane's bounds, at pane widths
//! from 320 to 800 px, while streaming, with a permission waiting, and
//! interrupted with Resume. Text shortens, the hint goes first, and the main
//! button keeps its label or its icon.
use crate::chat_kit::{
    fixtures,
    model::{Machine, PermissionOption, Turn, ViewModel},
    pane::ChatPane,
    permission,
};
use core::prelude::v1::test;
use gpui::*;
use herdr_client::tmux_daemon::SavingProblem;

const WIDTHS: [f32; 9] = [320., 400., 436., 440., 444., 500., 620., 700., 800.];

/// Everything the pane draws that could run past it.
const PARTS: [&str; 18] = [
    "chat-unsaved",
    "chat-unsaved-reason",
    "chat-machine",
    "chat-permission-title",
    "chat-permission-always",
    "chat-permission-answers",
    "chat-meta-full",
    "chat-meta-compact",
    "chat-meter",
    "chat-login",
    "chat-permission",
    "chat-composer",
    "chat-hint",
    "chat-primary-stop",
    "chat-primary-resume",
    "chat-primary-send",
    "chat-primary-send-ready",
    "chat-permission-held",
];

struct Host {
    pane: Entity<ChatPane>,
    width: Pixels,
}
impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .child(div().w(self.width).h_full().child(self.pane.clone()))
    }
}

fn interrupted() -> ViewModel {
    let mut vm = fixtures::state(1);
    vm.turn = Turn::Interrupted;
    vm
}

/// A permission whose title and Always allow are long, as a command is.
fn permission() -> ViewModel {
    let mut vm = fixtures::state(2);
    if let Some(request) = &mut vm.permission {
        request.title =
            "Claude Code asks: Run cargo test -p herdr-client chat_lane -- --test-threads 1".into();
        request.always = Some("cargo test -p herdr-client chat_lane".into());
    }
    vm
}

const LONG_MACHINE: &str = "a-machine-with-a-rather-long-name.example";

fn on_machine(name: &str) -> ViewModel {
    let mut vm = fixtures::state(1);
    vm.machine = Machine {
        name: name.into(),
        local: false,
    };
    vm
}

/// The longest words the line can have.
fn unsaved() -> ViewModel {
    let mut vm = on_machine("devbox");
    vm.unsaved = Some(SavingProblem::DiskFull);
    vm
}

fn states() -> [(&'static str, ViewModel, &'static str); 5] {
    [
        ("unsaved", unsaved(), "chat-primary-stop"),
        (
            "long machine name",
            on_machine(LONG_MACHINE),
            "chat-primary-stop",
        ),
        ("streaming", fixtures::state(1), "chat-primary-stop"),
        ("permission", permission(), "chat-primary-send"),
        ("interrupted", interrupted(), "chat-primary-resume"),
    ]
}

fn contains(outer: Bounds<Pixels>, inner: Bounds<Pixels>) -> bool {
    let slack = px(0.5);
    inner.origin.x >= outer.origin.x - slack
        && inner.origin.y >= outer.origin.y - slack
        && inner.origin.x + inner.size.width <= outer.origin.x + outer.size.width + slack
        && inner.origin.y + inner.size.height <= outer.origin.y + outer.size.height + slack
}

#[gpui::test]
fn nothing_passes_the_pane_at_any_width(cx: &mut TestAppContext) {
    cx.update(|cx| {
        cx.set_reduce_motion(true);
        crate::chat_kit::style::install_theme(cx);
    });
    for (name, vm, button) in states() {
        for width in WIDTHS {
            let mut cx = cx.clone();
            let (_, window) = cx.add_window_view(|_, cx| {
                let pane = cx.new(|cx| {
                    let mut pane = ChatPane::new(vm.clone(), cx);
                    pane.set_title_outside(true);
                    pane
                });
                Host {
                    pane,
                    width: px(width),
                }
            });
            window.simulate_resize(size(px(width), px(720.)));
            // The width is measured on one frame and used on the next.
            for _ in 0..3 {
                window.update(|window, cx| window.draw(cx).clear(cx));
            }
            let pane = window
                .debug_bounds("chat-pane")
                .unwrap_or_else(|| panic!("{name} at {width}: no pane"));
            assert_eq!(f32::from(pane.size.width), width, "{name} at {width}");
            let mut seen = 0;
            for part in PARTS {
                let Some(bounds) = window.debug_bounds(part) else {
                    continue;
                };
                seen += 1;
                assert!(
                    contains(pane, bounds),
                    "{name} at {width}: {part} {bounds:?} passes the pane {pane:?}"
                );
            }
            assert!(seen >= 4, "{name} at {width}: only {seen} parts drawn");
            assert!(
                window.debug_bounds(button).is_some(),
                "{name} at {width}: no {button}"
            );
            // The hint goes before the button gives up its label (#929 C2),
            // below 440 px; there Stop and Resume keep only their icon.
            let narrow = width < 440.;
            if name != "permission" {
                let main = window.debug_bounds(button).unwrap();
                assert_eq!(
                    f32::from(main.size.width) <= 40.,
                    narrow,
                    "{name} at {width}: {button} is {} px wide",
                    f32::from(main.size.width)
                );
            }
            // A state without a hint (the paste hint, while the composer
            // takes no pictures) draws none at any width.
            assert_eq!(
                window.debug_bounds("chat-hint").is_some(),
                !narrow && !vm.hint(true).is_empty(),
                "{name} at {width}: the hint"
            );
        }
    }
}

/// Opens the pane `width` px wide, in a window that has drawn it.
fn pane_at(
    cx: &mut TestAppContext,
    vm: ViewModel,
    width: f32,
) -> (Entity<ChatPane>, VisualTestContext) {
    pane_in(cx, vm, width, 720.)
}

fn pane_in(
    cx: &mut TestAppContext,
    vm: ViewModel,
    width: f32,
    height: f32,
) -> (Entity<ChatPane>, VisualTestContext) {
    let mut cx = cx.clone();
    cx.update(|cx| {
        cx.set_reduce_motion(true);
        crate::chat_kit::style::install_theme(cx);
    });
    let (host, window) = cx.add_window_view(|_, cx| {
        let pane = cx.new(|cx| {
            let mut pane = ChatPane::new(vm, cx);
            pane.set_title_outside(true);
            pane
        });
        Host {
            pane,
            width: px(width),
        }
    });
    window.simulate_resize(size(px(width), px(height)));
    for _ in 0..5 {
        window.update(|window, cx| window.draw(cx).clear(cx));
    }
    let pane = window.update(|_, cx| host.read(cx).pane.clone());
    (pane, window.clone())
}

/// A long machine name takes the room that is left and no more: the meter and
/// the login stand where they do beside a short one, and a short one is whole
/// (#1188). The tooltip has the whole name.
#[gpui::test]
fn only_a_long_machine_name_gives_way_in_the_header(cx: &mut TestAppContext) {
    for width in [620., 700., 800.] {
        let (_, mut short) = pane_at(cx, on_machine("devbox"), width);
        let (_, mut long) = pane_at(cx, on_machine(LONG_MACHINE), width);
        let at = |cx: &mut VisualTestContext, part| cx.debug_bounds(part).unwrap();
        assert_eq!(at(&mut short, "chat-meter"), at(&mut long, "chat-meter"));
        let (chip, login) = (at(&mut long, "chat-machine"), at(&mut long, "chat-login"));
        assert_eq!(login.size, at(&mut short, "chat-login").size, "{width}");
        assert_eq!(login.left() - chip.right(), px(crate::lattice::SNUG));
        assert!(login.right() <= at(&mut long, "chat-meter").left());
        assert!(chip.size.width >= px(72.), "{width}: {chip:?}");
        // The icon keeps its size, and the name stays on one line in the chip.
        let name = at(&mut long, "chat-machine-name");
        let whole = at(&mut short, "chat-machine-name");
        assert_eq!(name.origin, whole.origin, "{width}");
        assert_eq!(name.size.height, whole.size.height, "{width}");
        assert!(name.right() < chip.right(), "{width}: {name:?}");
        long.simulate_mouse_move(chip.center(), None, Modifiers::default());
        long.executor()
            .advance_clock(std::time::Duration::from_secs(2));
        long.run_until_parked();
        long.update(|window, cx| window.draw(cx).clear(cx));
        let tip: &'static str = Box::leak(format!("chat-tooltip:{LONG_MACHINE}").into_boxed_str());
        assert!(long.debug_bounds(tip).is_some(), "{width}");
    }
}

/// The chip ends right behind its name, however short that is.
#[gpui::test]
fn a_short_machine_name_has_no_empty_room_behind_it(cx: &mut TestAppContext) {
    let mut room = |name| {
        let (_, mut window) = pane_at(cx, on_machine(name), 800.);
        let name = window.debug_bounds("chat-machine-name").unwrap();
        window.debug_bounds("chat-machine").unwrap().right() - name.right()
    };
    let usual = room("devbox-in-the-attic");
    for name in ["a", "pi", "mac", "vps1", "mini5"] {
        assert_eq!(room(name), usual, "{name}");
    }
}

fn hover_tooltip(window: &mut VisualTestContext, target: &'static str) -> Vec<&'static str> {
    let bounds = window
        .debug_bounds(target)
        .unwrap_or_else(|| panic!("no {target}"));
    window.simulate_mouse_move(bounds.center(), None, Modifiers::default());
    window
        .executor()
        .advance_clock(std::time::Duration::from_secs(2));
    window.run_until_parked();
    window.update(|window, cx| window.draw(cx).clear(cx));
    [
        ("chat-tooltip:Resume", "Resume"),
        ("chat-tooltip:Stop (Esc)", "Stop (Esc)"),
        (
            "chat-tooltip:Resume, or send a message to carry on",
            "Resume, or send a message to carry on",
        ),
    ]
    .into_iter()
    .filter(|(selector, _)| window.debug_bounds(selector).is_some())
    .map(|(_, label)| label)
    .collect()
}

/// #929 review item 2: below 440 px Stop and Resume keep only their icon,
/// and their label shows in a tooltip; a shortened hint shows its whole
/// text in one.
#[gpui::test]
fn icon_buttons_and_a_short_hint_say_the_rest_in_a_tooltip(cx: &mut TestAppContext) {
    let (_, mut window) = pane_at(cx, interrupted(), 320.);
    assert_eq!(
        hover_tooltip(&mut window, "chat-primary-resume"),
        ["Resume"]
    );
    let (_, mut window) = pane_at(cx, fixtures::state(1), 320.);
    assert_eq!(
        hover_tooltip(&mut window, "chat-primary-stop"),
        ["Stop (Esc)"]
    );
    let (_, mut window) = pane_at(cx, interrupted(), 500.);
    assert_eq!(
        hover_tooltip(&mut window, "chat-hint"),
        ["Resume, or send a message to carry on"]
    );
}

/// #929 review item 2: a message the chat could not send comes back with a
/// notice, at every width: below 440 px too, where the hint goes. A long
/// notice shortens inside the pane.
#[gpui::test]
fn the_not_sent_notice_shows_at_every_width(cx: &mut TestAppContext) {
    for width in WIDTHS {
        let (pane, mut window) = pane_at(cx, interrupted(), width);
        window.update(|_, cx| pane.update(cx, |pane, cx| pane.restore_draft("hi", cx)));
        for _ in 0..2 {
            window.update(|window, cx| window.draw(cx).clear(cx));
        }
        let notice = window
            .debug_bounds("chat-hint")
            .unwrap_or_else(|| panic!("at {width}: no notice"));
        let whole = window.debug_bounds("chat-pane").unwrap();
        assert!(
            contains(whole, notice),
            "at {width}: the notice passes the pane"
        );
        let button = window.debug_bounds("chat-primary-send-ready").unwrap();
        assert!(contains(whole, button), "at {width}: Send passes the pane");
        assert!(
            notice.origin.x + notice.size.width <= button.origin.x + px(0.5),
            "at {width}: the notice runs under Send"
        );
    }
}

/// #929 C3: a few percent of context shows as a dot of at least 4 px inside
/// the meter's track, not as a sliver that reads as "‹".
#[gpui::test]
fn a_little_context_shows_as_a_dot_in_the_meter(cx: &mut TestAppContext) {
    for usage in [1, 3] {
        let mut vm = fixtures::state(1);
        vm.usage = Some(usage);
        let (_, mut window) = pane_at(cx, vm, 800.);
        let track = window.debug_bounds("chat-meter-track").unwrap();
        let fill = window.debug_bounds("chat-meter-fill").unwrap();
        assert!(f32::from(fill.size.width) >= 4., "{usage} %: {fill:?}");
        assert!(
            contains(track, fill),
            "{usage} %: {fill:?} outside {track:?}"
        );
    }
}

/// #1028: the message box, the cards and the text share one left and one
/// right edge; a step's words start there too, inside its hover fill.
#[gpui::test]
fn the_box_the_cards_and_the_text_share_their_edges(cx: &mut TestAppContext) {
    for width in WIDTHS {
        let (_, mut window) = pane_at(cx, permission(), width);
        let mut sides = |part: &'static str| {
            let bounds = window
                .debug_bounds(part)
                .unwrap_or_else(|| panic!("at {width}: no {part}"));
            (f32::from(bounds.left()), width - f32::from(bounds.right()))
        };
        let edge = crate::lattice::BLOCK;
        assert_eq!(sides("chat-composer"), (edge, edge), "at {width}");
        assert_eq!(sides("chat-permission"), (edge, edge), "at {width}");
        let inside = crate::lattice::GAP;
        assert_eq!(
            sides("chat-step"),
            (edge - inside, edge - inside),
            "at {width}"
        );
    }
}

/// #1028: the card, a message, the card's command and Deny are fills or words alone, and get
/// outlines with Increase Contrast.
#[gpui::test]
fn surfaces_are_outlined_only_under_increase_contrast(cx: &mut TestAppContext) {
    use crate::chat_kit::{composer, style};
    use std::rc::Rc;
    cx.update(|cx| {
        style::install_theme(cx);
        let mut look = style::theme(cx);
        for high in [false, true] {
            look.high = high;
            let outlined = |style: &StyleRefinement| style.border_widths.top.is_some();
            let request = fixtures::state(2).permission.unwrap();
            let mut card = permission::card(
                permission::Card {
                    permission: &request,
                    room: None,
                    away: None,
                    held: None,
                    always: false,
                    more_open: false,
                },
                permission::Handlers {
                    toggle_always: Rc::new(|_, _| {}),
                    toggle_more: Rc::new(|_, _| {}),
                    answer: Rc::new(|_, _, _| {}),
                },
                &look,
            );
            assert!(card.style().background.is_some());
            assert_eq!(outlined(card.style()), high, "the card");
            // A person's message is a grey step from the pane (#1076).
            let fill = crate::tmux_snapshot::design::bubble(&look);
            let mut bubble = crate::chat_kit::rows::bubble(fill, &look);
            assert_eq!(bubble.style().background, Some(fill.into()));
            assert_eq!(outlined(bubble.style()), high, "the bubble");
            let mut deny = style::button("deny", style::Button::Plain, "Deny", &look);
            assert_eq!(outlined(deny.style()), high, "Deny");
            assert_eq!(outlined(look.outlined(div()).style()), high);
            // The message box shows focus by its caret alone until then.
            let [rest, typing] = [false, true].map(|on| composer::edge(on, &look));
            assert_eq!([rest, typing].map(|e| e.is_transparent()), [!high; 2]);
            assert_eq!(rest != typing, high, "the message box");
        }
    });
}

/// A waiting permission with this lasting answer and command.
fn asking(always: &str, command: &str) -> ViewModel {
    let mut vm = fixtures::state(2);
    let request = vm.permission.as_mut().unwrap();
    request.always = Some(always.into());
    request.body = command.into();
    vm
}

/// The lasting answer shows two lines of the agent's words at most, all of
/// them in the tooltip, and never without the line that says it lasts. A name
/// with nothing in it to read gets our words.
#[gpui::test]
fn the_lasting_answer_is_short_named_and_says_it_lasts(cx: &mut TestAppContext) {
    let long = "Yes, and don't ask again for these commands ".repeat(40);
    for (name, lines) in [
        ("Yes, always", 1.),
        (&long, 2.),
        ("", 1.),
        (" \n\u{200b}", 1.),
    ] {
        let (_, mut window) = pane_at(cx, asking(name, "ls"), 320.);
        let words = window.debug_bounds("chat-permission-always-words").unwrap();
        assert_eq!(words.size.height, px(16. * lines), "{name:?}");
        let ours = window.debug_bounds("chat-permission-lasting").unwrap();
        assert!(ours.top() >= words.bottom() && ours.size.height >= px(16.));
        let said = permission::readable(name).unwrap_or(permission::UNNAMED.into());
        window.simulate_mouse_move(words.center(), None, Modifiers::default());
        window
            .executor()
            .advance_clock(std::time::Duration::from_secs(2));
        window.run_until_parked();
        window.update(|window, cx| window.draw(cx).clear(cx));
        let tip: &'static str = Box::leak(format!("chat-tooltip:{said}").into_boxed_str());
        assert!(window.debug_bounds(tip).is_some(), "{name:?}");
    }
}

/// However long the command and the lasting answer are, the card shows the
/// command's first lines as it appears: with the buttons where both fit, and
/// before them in a pane too short for that.
#[gpui::test]
fn the_command_shows_first_in_a_pane_of_any_height(cx: &mut TestAppContext) {
    let label = "Yes, and don't ask again for these commands ".repeat(40);
    let command = "rm -rf build\n".repeat(100);
    for (height, both) in [(720., true), (420., true), (300., false), (240., false)] {
        let (pane, mut window) = pane_in(cx, asking(&label, &command), 320., height);
        let list = window.update(|_, cx| pane.read(cx).shown());
        let body = window.debug_bounds("chat-permission-body").unwrap();
        let answers = window.debug_bounds("chat-permission-answers").unwrap();
        assert!(body.top() >= list.top(), "{height}: {body:?} in {list:?}");
        assert!(body.size.height >= px(50.), "{height}: {body:?}");
        assert!(body.top() + px(30.) <= list.bottom(), "{height}: {body:?}");
        assert_eq!(answers.bottom() <= list.bottom(), both, "{height}");
    }
}

/// Under More, a lasting answer says so in full after the agent's name for
/// it, however long that name is.
#[gpui::test]
fn a_lasting_answer_under_more_says_so_after_any_name(cx: &mut TestAppContext) {
    let long = "Allow these commands from now on ".repeat(10);
    let mut widths = Vec::new();
    for name in ["Allow", &long] {
        let mut vm = asking("Yes, always", "ls");
        vm.permission.as_mut().unwrap().more = vec![PermissionOption {
            id: "a".into(),
            label: name.into(),
            lasting: true,
        }];
        let (_, mut window) = pane_at(cx, vm, 700.);
        let more = window.debug_bounds("chat-permission-more").unwrap();
        window.simulate_click(more.center(), Modifiers::none());
        window.update(|window, cx| window.draw(cx).clear(cx));
        let row = window.debug_bounds("chat-permission-option").unwrap();
        let ours = window
            .debug_bounds("chat-permission-option-lasting")
            .unwrap();
        assert!(row.size.width <= px(320.), "{row:?}");
        assert!(ours.right() <= row.right() && ours.left() > row.left());
        widths.push(ours.size.width);
    }
    assert!(widths[0] > px(50.) && widths[0] == widths[1], "{widths:?}");
}

/// A card shown from its top stays where it is when a row arrives above it,
/// in a pane of any height.
#[gpui::test]
fn a_waiting_card_stays_when_a_row_arrives(cx: &mut TestAppContext) {
    let command = "rm -rf build\n".repeat(100);
    for height in [720., 420., 300., 240.] {
        let vm = asking("Yes, always", &command);
        let (pane, mut window) = pane_in(cx, vm.clone(), 320., height);
        let before = window.debug_bounds("chat-permission").unwrap();
        for more in 1..=2 {
            let mut vm = vm.clone();
            for _ in 0..more {
                vm.items.push(vm.items[0].clone());
            }
            window.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm, cx)));
            for _ in 0..3 {
                window.update(|window, cx| window.draw(cx).clear(cx));
            }
            let after = window.debug_bounds("chat-permission");
            assert_eq!(after, Some(before), "{height}, {more} more");
        }
    }
}

/// A reader scrolled up keeps the place when a row arrives at the end.
#[gpui::test]
fn a_reader_keeps_the_place_when_a_row_arrives(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(1);
    let row = vm.items[0].clone();
    vm.items = vec![row.clone(); 60];
    let (pane, mut window) = pane_at(cx, vm.clone(), 700.);
    let place = |window: &mut VisualTestContext| {
        window.update(|_, cx| {
            let top = pane.read(cx).list_top();
            (top.item_ix, top.offset_in_item)
        })
    };
    let position = window.debug_bounds("chat-pane").unwrap().center();
    window.simulate_event(ScrollWheelEvent {
        position,
        delta: ScrollDelta::Pixels(point(px(0.), px(700.))),
        ..Default::default()
    });
    window.update(|window, cx| window.draw(cx).clear(cx));
    let before = place(&mut window);
    assert!(before.0 > 0 && before.0 < 60, "{before:?}");
    vm.items.push(row);
    window.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm, cx)));
    window.update(|window, cx| window.draw(cx).clear(cx));
    assert_eq!(place(&mut window), before);
}

/// Of two long requests back to back, the second opens at its first line,
/// however far the first was scrolled: in the same chat, and in another chat
/// that numbers its requests the same.
#[gpui::test]
fn the_next_long_command_opens_at_its_first_line(cx: &mut TestAppContext) {
    let command = "rm -rf build\n".repeat(100);
    let mut vm = asking("Yes, always", &command);
    let (pane, mut window) = pane_at(cx, vm.clone(), 700.);
    let line = |window: &mut VisualTestContext| {
        let body = window.debug_bounds("chat-permission-body").unwrap();
        window
            .debug_bounds("chat-permission-command")
            .unwrap()
            .top()
            - body.top()
    };
    let first = line(&mut window);
    for other_chat in [false, true] {
        let position = window
            .debug_bounds("chat-permission-body")
            .unwrap()
            .center();
        window.simulate_event(ScrollWheelEvent {
            position,
            delta: ScrollDelta::Pixels(point(px(0.), px(-100_000.))),
            ..Default::default()
        });
        window.update(|window, cx| window.draw(cx).clear(cx));
        assert!(
            line(&mut window) < first - px(100.),
            "the first was scrolled"
        );
        let key = &mut vm.permission.as_mut().unwrap().key;
        match other_chat {
            true => key.chat = "another".into(),
            false => key.number += 1,
        }
        let next = vm.clone();
        window.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(next, cx)));
        for _ in 0..3 {
            window.update(|window, cx| window.draw(cx).clear(cx));
        }
        assert_eq!(line(&mut window), first, "another chat: {other_chat}");
    }
}

/// A key that brings a tall card back shows it from its top again.
#[gpui::test]
fn a_key_brings_a_tall_card_back_from_its_top(cx: &mut TestAppContext) {
    let mut vm = asking("Yes, always", &"rm -rf build\n".repeat(100));
    vm.items = vec![vm.items[0].clone(); 60];
    let (pane, mut window) = pane_in(cx, vm, 320., 240.);
    window.update(|window, cx| {
        let field = pane.read(cx).field().clone();
        window.focus(&field.focus_handle(cx), cx);
    });
    let before = window.debug_bounds("chat-permission").unwrap();
    let position = window
        .debug_bounds("chat-permission-title")
        .unwrap()
        .center();
    window.simulate_event(ScrollWheelEvent {
        position,
        delta: ScrollDelta::Pixels(point(px(0.), px(100_000.))),
        ..Default::default()
    });
    window.update(|window, cx| window.draw(cx).clear(cx));
    assert_ne!(window.debug_bounds("chat-permission"), Some(before));
    window.simulate_keystrokes("cmd-enter");
    for _ in 0..3 {
        window.update(|window, cx| window.draw(cx).clear(cx));
    }
    assert_eq!(window.debug_bounds("chat-permission"), Some(before));
}
