//! #929: nothing in the chat pane passes the pane's bounds, at pane widths
//! from 320 to 800 px, while streaming, with a permission waiting, and
//! interrupted with Resume. Text shortens, the hint goes first, and the main
//! button keeps its label or its icon.
use crate::chat_kit::{
    fixtures,
    model::{Turn, ViewModel},
    pane::ChatPane,
};
use core::prelude::v1::test;
use gpui::*;

const WIDTHS: [f32; 4] = [320., 400., 500., 800.];

/// Everything the pane draws that could run past it.
const PARTS: [&str; 15] = [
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

fn states() -> [(&'static str, ViewModel, &'static str); 3] {
    [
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
            assert_eq!(
                window.debug_bounds("chat-hint").is_none(),
                narrow,
                "{name} at {width}: the hint"
            );
        }
    }
}
