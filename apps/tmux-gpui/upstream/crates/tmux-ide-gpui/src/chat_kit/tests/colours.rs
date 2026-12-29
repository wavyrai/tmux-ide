//! #1076: the colours the chat paints, read from the pane as it is drawn in
//! every theme: its words read, blue is only "Working", and the card, the
//! bubble and Allow have the app's own fills.
use crate::{
    chat_kit::{
        fixtures,
        model::{Link, ViewModel},
        pane::ChatPane,
    },
    contrast::Contrast,
    tmux_snapshot::{
        design::{self, InkProbes},
        ink,
    },
};
use core::prelude::v1::test;
use gpui::*;
use std::collections::BTreeMap;

struct Drawn {
    inks: BTreeMap<String, Hsla>,
    quads: Vec<Quad>,
}

fn open(cx: &mut TestAppContext, vm: ViewModel) -> (Entity<ChatPane>, &mut VisualTestContext) {
    cx.update(crate::chat_kit::style::install_theme);
    let (pane, cx) = cx.add_window_view(|_, cx| ChatPane::new(vm, cx));
    cx.simulate_resize(size(px(700.), px(800.)));
    (pane, cx)
}

fn draw(cx: &mut VisualTestContext) -> Drawn {
    cx.update(|_, cx| cx.set_global(InkProbes::default()));
    for _ in 0..2 {
        cx.run_until_parked();
        cx.update(|window, cx| window.draw(cx).clear(cx));
    }
    cx.update(|window, cx| Drawn {
        inks: cx.global::<InkProbes>().0.clone(),
        quads: window.painted_quads(),
    })
}

/// The quads painted exactly over the element `selector`.
fn at(cx: &mut VisualTestContext, drawn: &Drawn, selector: &'static str) -> Vec<Quad> {
    let bounds = cx.debug_bounds(selector).unwrap();
    let scaled = cx.update(|window, _| bounds.scale(window.scale_factor()));
    let quads = drawn.quads.iter().filter(|quad| quad.bounds == scaled);
    quads.cloned().collect()
}

fn fills(cx: &mut VisualTestContext, drawn: &Drawn, selector: &'static str) -> Vec<Hsla> {
    let quads = at(cx, drawn, selector);
    quads
        .iter()
        .filter_map(|q| q.background.as_solid())
        .collect()
}

/// The 28 themes, and Match macOS in light and dark, at both contrasts.
fn palettes() -> Vec<(String, bezel_theme::Theme)> {
    let mut all = Vec::new();
    for (name, mut theme) in ink::tests::catalog_themes() {
        all.push((name.clone(), design::palette(&theme)));
        theme.contrast = Contrast::High;
        all.push((
            format!("{name}, increased contrast"),
            design::palette(&theme),
        ));
    }
    assert_eq!(all.len(), 60);
    all
}

fn wear(cx: &mut VisualTestContext, bezel: &bezel_theme::Theme) {
    cx.update(|window, cx| {
        cx.set_global(bezel.clone());
        window.refresh();
    });
}

#[gpui::test]
fn the_chats_words_read_in_every_theme(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(2);
    let request = vm.permission.as_mut().unwrap();
    request.context = Some("in ~/Developer/tmux-ide".into());
    assert!(request.always.is_some());
    let (_, cx) = open(cx, vm);
    let mut misses = Vec::new();
    for (name, bezel) in palettes() {
        wear(cx, &bezel);
        let drawn = draw(cx);
        let card = design::permission_card(&bezel);
        let hovered = bezel_theme::flatten(bezel.element_hover, card);
        for (key, plate) in [
            ("chat-permission-title", card),
            ("chat-permission-lasting", card),
            ("chat-key-\u{2318}\u{232b}", card),
            ("chat-key-\u{2318}\u{232b}", hovered),
            ("chat-key-\u{2318}\u{21a9}", bezel.solid),
            ("chat-permission-command", bezel.terminal_bg),
            ("chat-permission-context", bezel.terminal_bg),
            ("chat-placeholder", bezel.surface),
        ] {
            let ink = drawn.inks.get(key);
            let ink = *ink.unwrap_or_else(|| panic!("{key}: {:?}", drawn.inks.keys()));
            let ratio = bezel_theme::contrast_ratio(bezel_theme::flatten(ink, plate), plate);
            if ratio < 4.5 {
                misses.push(format!("{name}: {key} {ratio:.2}"));
            }
        }
    }
    assert!(misses.is_empty(), "{misses:#?}");
}

#[gpui::test]
fn the_card_the_bubble_and_allow_have_their_own_fills(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(2);
    vm.items = fixtures::state(1).items;
    vm.items.truncate(1);
    let (_, cx) = open(cx, vm);
    for (name, bezel) in palettes() {
        wear(cx, &bezel);
        let drawn = draw(cx);
        for (selector, want) in [
            ("chat-permission", design::permission_card(&bezel)),
            ("chat-bubble", design::bubble(&bezel)),
            ("chat-permission-allow", bezel.solid),
        ] {
            let painted = fills(cx, &drawn, selector);
            assert!(painted.contains(&want), "{name}: {selector} {painted:?}");
        }
        assert_ne!(bezel.solid, bezel.busy, "{name}");
    }
}

/// The header's chips stand off the pane in every theme, and their words read.
#[gpui::test]
fn the_headers_chips_show_and_their_words_read(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, fixtures::state(1));
    for (name, bezel) in palettes() {
        wear(cx, &bezel);
        let drawn = draw(cx);
        let fill = design::chip(&bezel);
        let painted = fills(cx, &drawn, "chat-agent");
        assert!(painted.contains(&fill), "{name}: {painted:?}");
        let ink = bezel_theme::flatten(drawn.inks["chat-chip"], fill);
        let ratio = bezel_theme::contrast_ratio(ink, fill);
        assert!(ratio >= 4.5, "{name}: {ratio:.2}");
    }
}

/// "Working" and its spinner are blue, as in the sidebar.
#[gpui::test]
fn working_is_blue_in_the_chat(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, fixtures::state(1));
    for (name, bezel) in palettes() {
        wear(cx, &bezel);
        let drawn = draw(cx);
        for key in ["chat-working", "chat-spinner"] {
            assert_eq!(drawn.inks[key], bezel.busy, "{name}: {key}");
        }
        // The line under the message box is words too.
        let hint = drawn.inks["chat-hint"];
        let ratio = bezel_theme::contrast_ratio(hint, bezel.surface);
        assert!(ratio >= 4.5, "{name}: the hint {ratio:.2}");
    }
}

/// A person's own message has an outline with Increase Contrast, in the pane
/// as it is drawn, and loses it again.
#[gpui::test]
fn increase_contrast_outlines_the_bubble_in_the_pane(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(1);
    let later = vm.items.remove(0);
    let (pane, cx) = open(cx, vm.clone());
    vm.items = vec![later.clone()];
    cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm.clone(), cx)));
    let outlined = |cx: &mut VisualTestContext| {
        let drawn = draw(cx);
        let quads = at(cx, &drawn, "chat-bubble");
        assert!(!quads.is_empty());
        quads
            .iter()
            .any(|q| q.border_widths.top.0 > 0. && !q.border_color.is_transparent())
    };
    assert!(!outlined(cx));
    for on in [true, false, true] {
        cx.update(|_, cx| {
            pane.update(cx, |pane, cx| {
                assert!(pane.set_outlined(on, cx));
                assert!(!pane.set_outlined(on, cx), "only a change draws afresh");
                cx.notify();
            })
        });
        assert_eq!(outlined(cx), on);
    }
    // A message sent while it is on has one too.
    vm.items = Vec::new();
    cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm.clone(), cx)));
    vm.items = vec![later];
    cx.update(|_, cx| pane.update(cx, |pane, cx| pane.set_view_model(vm, cx)));
    assert!(outlined(cx));
}

/// The empty field lies over its placeholder: a click on the words puts the
/// keyboard there, and typing replaces them.
#[gpui::test]
fn a_click_on_the_placeholder_types_in_the_field(cx: &mut TestAppContext) {
    let (pane, cx) = open(cx, fixtures::state(1));
    assert!(draw(cx).inks.contains_key("chat-placeholder"));
    let words = cx.debug_bounds("chat-placeholder").unwrap();
    cx.simulate_click(words.center(), Modifiers::default());
    cx.simulate_input("hi");
    assert!(!draw(cx).inks.contains_key("chat-placeholder"));
    pane.read_with(cx, |pane, cx| {
        assert_eq!(pane.field().read(cx).content(), "hi")
    });
}

/// The box is as high with the first letter in it as with the placeholder, so
/// the chat above it stays where it is.
#[gpui::test]
fn the_message_box_keeps_its_height_at_the_first_letter(cx: &mut TestAppContext) {
    let (_, cx) = open(cx, fixtures::state(1));
    assert!(draw(cx).inks.contains_key("chat-placeholder"));
    let empty = cx.debug_bounds("chat-composer").unwrap();
    let words = cx.debug_bounds("chat-placeholder").unwrap();
    let line = px(crate::typography::TEXT.line());
    assert_eq!(words.size.height, line);
    cx.simulate_click(words.center(), Modifiers::default());
    cx.simulate_input("h");
    assert!(!draw(cx).inks.contains_key("chat-placeholder"));
    assert_eq!(cx.debug_bounds("chat-composer").unwrap(), empty);
    cx.simulate_keystrokes("backspace");
    assert!(draw(cx).inks.contains_key("chat-placeholder"));
    assert_eq!(cx.debug_bounds("chat-composer").unwrap(), empty);
}

/// In a narrow chat the placeholder wraps, and every line of it takes a click.
#[gpui::test]
fn a_click_on_any_line_of_the_placeholder_types_in_the_field(cx: &mut TestAppContext) {
    let mut vm = fixtures::state(1);
    vm.link = Link::Connecting;
    let (pane, cx) = open(cx, vm);
    cx.simulate_resize(size(px(260.), px(800.)));
    draw(cx);
    let words = cx.debug_bounds("chat-placeholder").unwrap();
    let line = px(crate::typography::TEXT.line());
    let lines = (words.size.height / line).round() as usize;
    assert!(lines >= 3, "{words:?}");
    for at in (0..lines).rev() {
        cx.update(|window, cx| window.blur(cx));
        draw(cx);
        cx.simulate_click(
            words.origin + point(px(4.), line * (at as f32 + 0.5)),
            Modifiers::default(),
        );
        draw(cx);
        cx.update(|window, cx| {
            let field = pane.read(cx).field().focus_handle(cx);
            assert!(field.is_focused(window), "line {at}");
        });
    }
    cx.simulate_input("hi");
    pane.read_with(cx, |pane, cx| {
        assert_eq!(pane.field().read(cx).content(), "hi")
    });
}
