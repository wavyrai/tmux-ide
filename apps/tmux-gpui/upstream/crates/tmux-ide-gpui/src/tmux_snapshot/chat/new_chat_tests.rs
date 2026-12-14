//! A started chat lands (#922): its pane is selected once the layout
//! badges it with the chat's id, and its composer gets the keyboard once the
//! pane is ready, even when the pane showed up before its badge.
use super::*;
use herdr_client::tmux_daemon::CreatedChat;

fn started() -> ChatId {
    ChatId::try_from("chat_started00001".to_owned()).unwrap()
}

fn focused_on(view: &Entity<SnapshotView>, pane: &str, cx: &mut VisualTestContext) -> bool {
    cx.update(|window, cx| {
        let view = view.read(cx);
        let panel = view.panels.get(pane).expect("the chat panel is open");
        let body = panel
            .as_any()
            .downcast_ref::<ChatPanel>()
            .unwrap()
            .body_entity();
        body.read(cx).field().focus_handle(cx).is_focused(window)
    })
}

/// The panes the window asked the worker to select.
fn selected(receiver: &mpsc::Receiver<browser::Command>) -> Vec<String> {
    receiver
        .try_iter()
        .filter_map(|c| match c {
            browser::Command::Pane { id, .. } => Some(id),
            _ => None,
        })
        .collect()
}

fn settle(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    tick(view, cx);
    draw(cx);
    cx.run_until_parked();
    draw(cx);
    cx.run_until_parked();
}

#[gpui::test]
fn the_new_chat_is_selected_and_its_composer_takes_the_keyboard(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = open(cx, false);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.new_chat_answered(
                Ok(CreatedChat {
                    chat_id: started(),
                    semantic_pane_id: "pane-chat".into(),
                    pane: "%9".into(),
                    session: "$1".into(),
                    window: "@1".into(),
                }),
                cx,
            )
        })
    });
    // The split pane is in the layout before its badge: nothing moves yet.
    settle(&view, cx);
    assert!(selected(&receiver).is_empty());
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.chat_panes.insert(
                "pane-b".into(),
                ChatBadge {
                    chat_id: started(),
                    harness: ChatHarness::ClaudeCode,
                },
            );
            cx.notify();
        })
    });
    settle(&view, cx);
    // The window repaints while the worker has not answered yet.
    for _ in 0..3 {
        cx.update(|_, cx| view.update(cx, |_, cx| cx.notify()));
        settle(&view, cx);
    }
    assert_eq!(
        selected(&receiver),
        vec!["pane-b"],
        "the chat's pane is selected, once"
    );
    assert!(
        !focused_on(&view, "pane-b", cx),
        "not before the pane is ready"
    );
    // The worker answers the selection: pane-b is selected and ready.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.request = view.browser_request;
            view.browser_state.selected_pane = Some("pane-b".into());
            view.browser_state.input_ready = true;
            cx.notify();
        })
    });
    settle(&view, cx);
    assert!(
        focused_on(&view, "pane-b", cx),
        "the composer has the keyboard"
    );
    view.read_with(cx, |view, _| {
        assert!(view.chat.new_chat.landing().is_none())
    });
    assert!(selected(&receiver).is_empty());
}

#[gpui::test]
fn another_chat_badge_is_not_the_new_one(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = open(cx, false);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.new_chat_answered(
                Ok(CreatedChat {
                    chat_id: started(),
                    semantic_pane_id: "pane-chat".into(),
                    pane: "%9".into(),
                    session: "$1".into(),
                    window: "@1".into(),
                }),
                cx,
            );
            view.browser_state.chat_panes.insert(
                "pane-b".into(),
                ChatBadge {
                    chat_id: chat_id(),
                    harness: ChatHarness::ClaudeCode,
                },
            );
            cx.notify();
        })
    });
    settle(&view, cx);
    assert!(selected(&receiver).is_empty());
    view.read_with(cx, |view, _| {
        assert!(view.chat.new_chat.landing().is_some(), "still waiting")
    });
}

/// A chat that opened in another tmux window is asked for once, however
/// often the window repaints before the worker brings that window up.
#[gpui::test]
fn a_chat_in_another_window_is_asked_for_once(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = open(cx, false);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.panes.push(browser::Choice {
                id: "pane-c".into(),
                label: "pane-c".into(),
                pane_count: None,
                window_id: Some("other".into()),
                browser_icon: None,
                display_name_source: None,
                window_label: None,
                largest_window: None,
            });
            view.browser_state.chat_panes.insert(
                "pane-c".into(),
                ChatBadge {
                    chat_id: started(),
                    harness: ChatHarness::ClaudeCode,
                },
            );
            view.new_chat_answered(
                Ok(CreatedChat {
                    chat_id: started(),
                    semantic_pane_id: "pane-chat".into(),
                    pane: "%9".into(),
                    session: "$1".into(),
                    window: "@2".into(),
                }),
                cx,
            );
        })
    });
    let frame = view.read_with(cx, |view, _| view.frame.clone());
    for _ in 0..4 {
        cx.update(|_, cx| view.update(cx, |_, cx| cx.notify()));
        settle(&view, cx);
    }
    // The worker comes back on the same pane: it did not move to pane-c.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.frame = frame.clone();
            view.browser_state.frame = frame;
            view.browser_state.request = view.browser_request;
            view.browser_state.selected_pane = Some("pane-a".into());
            view.browser_state.input_ready = true;
            cx.notify();
        })
    });
    for _ in 0..4 {
        cx.update(|_, cx| view.update(cx, |_, cx| cx.notify()));
        settle(&view, cx);
    }
    assert_eq!(
        selected(&receiver),
        vec!["pane-c"],
        "asked once, not on every frame"
    );
    // Each pass that lands the chat before the worker moves asks nothing more.
    for _ in 0..3 {
        cx.update(|window, cx| view.update(cx, |view, cx| view.land_new_chat(window, cx)));
        cx.run_until_parked();
    }
    assert!(selected(&receiver).is_empty(), "no second request");
}
