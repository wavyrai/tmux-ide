//! #1022: the new window's size may never come: another client holds it, or
//! it is smaller than the app asks for. The old window then goes after a
//! moment, and a key typed meanwhile is delivered to the new pane.
use super::*;
use crate::tmux_snapshot::{
    browser_native_transition::Transition, display_frame::DisplayFrame, pending_input::Target,
};

fn frame(cols: u16, rows: u16) -> DisplayFrame {
    DisplayFrame::Native(Arc::new(crate::terminal_painter::NativeFrame {
        rows: Vec::new(),
        width: cols,
        height: rows,
        cursor: None,
    }))
}
/// A window of the session, up at `size` on `pane` and taking input.
fn up(request: u64, pane: &str, size: (u16, u16)) -> browser::State {
    browser::State {
        request,
        surface: browser::Surface::Workspace,
        selected_session: Some("session".into()),
        selected_pane: Some(pane.into()),
        presence_revision: 1,
        input_ready: true,
        status: "Connected".into(),
        frame: Some(frame(size.0, size.1)),
        copy_region: Some(crate::tmux_snapshot::copy::Region {
            id: pane.into(),
            left: 0,
            top: 0,
            width: 1,
            height: 1,
            wrapped: vec![false],
        }),
        input_targets: vec![Target {
            id: pane.into(),
            token: if pane == "old" { "a" } else { "b" }.repeat(64),
        }],
        panes: serde_json::from_value(serde_json::json!([
            {"id":"old","label":"Old","windowId":"window.one"},
            {"id":"new","label":"New","windowId":"window.two"},
        ]))
        .unwrap(),
        ..Default::default()
    }
}

#[gpui::test]
fn keys_reach_a_window_whose_size_never_comes(cx: &mut TestAppContext) {
    for stuck in [(120, 40), (20, 5)] {
        let (sender, receiver) = mpsc::sync_channel(32);
        let (view, cx) = cx.add_window_view(|w, cx| make_view(w, cx, sender));
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                let old = up(view.browser_request, "old", (80, 24));
                view.presence.acknowledge(1);
                view.apply_browser_state(Some(old.clone()), cx);
                receiver.try_iter().for_each(drop);
                view.select(Selection::Pane("new".into()), window, cx);
                // As the next draw does.
                view.terminal_focus.focus(window, cx);
                receiver.try_iter().for_each(drop);
                let mut transition = Transition::default();
                transition.fitted(80, 24);
                let request = view.browser_request;
                transition.begin(&old, request, Some("new"), 0);
                let mut opening = up(request, "new", (0, 0));
                opening.frame = None;
                opening.input_ready = false;
                opening.input_targets.clear();
                opening.status = "Connecting terminal".into();
                let new = up(request, "new", stuck);
                for (state, now) in [(&opening, 10), (&new, 100), (&new, 699)] {
                    let shown = transition.publication(state, true, now);
                    assert!(shown.retained_preview, "{now} ms");
                    view.apply_browser_state(Some(shown), cx);
                }
                view.terminal_key(&key("enter"), window, cx);
                view.replace_text_in_range(None, "typed", window, cx);
                assert!(receiver.try_iter().next().is_none(), "sent too early");
                let shown = transition.publication(&new, true, 700);
                assert!(!shown.retained_preview, "the wait ends");
                assert_eq!(shown.frame.as_ref().unwrap().view().width(), stuck.0);
                view.apply_browser_state(Some(shown), cx);
                let sent: Vec<_> = (receiver.try_iter())
                    .filter_map(|command| match command {
                        browser::Command::Input {
                            id, input_target, ..
                        } => Some((id, input_target.unwrap())),
                        _ => None,
                    })
                    .collect();
                assert_eq!(sent, vec![("new".to_owned(), "b".repeat(64)); 2]);
                assert!(!view.input_interrupted);
            })
        });
    }
}
