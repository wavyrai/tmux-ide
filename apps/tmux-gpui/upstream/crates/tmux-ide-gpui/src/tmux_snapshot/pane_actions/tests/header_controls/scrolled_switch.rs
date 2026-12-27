//! A click on another pane's drawn title or list row while the selected pane
//! is scrolled up goes there, and what is typed next waits for that pane.
use super::*;
use crate::tmux_snapshot::{copy, keys::Input, pending_input::Target};

#[gpui::test]
fn a_drawn_title_and_list_row_lead_out_of_a_scrolled_up_pane(cx: &mut TestAppContext) {
    for place in ["pane-title:pane-b", "tmux-sidebar-pane:pane-b"] {
        let (sender, receiver) = mpsc::sync_channel(64);
        let (view, cx) = cx.add_window_view(|window, cx| header_view(window, cx, sender));
        cx.simulate_resize(size(px(900.), px(700.)));
        cx.update(|window, cx| window.draw(cx).clear(cx));
        receiver.try_iter().for_each(drop);
        crate::tmux_snapshot::fit_test_support::settle(&view, cx, &receiver);
        cx.update(|window, cx| {
            view.update(cx, |v, _| {
                v.input_interrupted = false;
                v.browser_state.history_offset = 12;
                v.browser_state.input_ready = false;
                v.browser_state.input_targets.clear();
                v.browser_state.presence_revision = 1;
                v.browser_state.copy_region = Some(region("pane-a", 0, 9));
            });
            window.draw(cx).clear(cx);
        });
        receiver.try_iter().for_each(drop);
        let at = cx.debug_bounds(place).unwrap().center();
        cx.simulate_click(at, Modifiers::default());
        assert!(
            matches!(receiver.try_recv().unwrap(), browser::Command::Pane { id, .. } if id == "pane-b"),
            "{place}"
        );
        cx.simulate_input("new");
        assert!(receiver.try_recv().is_err(), "{place}: sent too early");
        assert!(!view.read_with(cx, |v, _| v.input_interrupted), "{place}");
        cx.update(|_, cx| {
            view.update(cx, |v, cx| {
                let mut state = v.browser_state.clone();
                state.request = v.browser_request;
                state.selected_pane = Some("pane-b".into());
                state.history_offset = 0;
                state.input_ready = true;
                state.copy_region = Some(region("pane-b", 10, 10));
                state.input_targets = vec![Target {
                    id: "pane-b".into(),
                    token: "b".repeat(64),
                }];
                v.apply_browser_state(Some(state), cx);
            });
        });
        let mut typed = String::new();
        for command in receiver.try_iter() {
            if let browser::Command::Input {
                id,
                input: Input::Text(text),
                ..
            } = command
            {
                assert_eq!(id, "pane-b", "{place}");
                typed.push_str(&text);
            }
        }
        assert_eq!(typed, "new", "{place}");
    }
}
fn region(id: &str, top: u16, height: u16) -> copy::Region {
    copy::Region {
        id: id.into(),
        left: 0,
        top,
        width: 40,
        height,
        wrapped: vec![false; usize::from(height)],
    }
}
