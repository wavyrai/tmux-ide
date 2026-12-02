//! New chat (#922) from the palette, the menu bar and ⌘⇧N: each asks the
//! daemon for one chat beside the focused pane, only where the window's
//! daemon runs chats, and a refusal says why in the toast.
use super::*;
use crate::tmux_snapshot::menu_bar::{NewChat, menus};
use herdr_client::tmux_daemon::{
    ChatCreate, ChatCreateError, ChatId, CreatedChat, Error as DaemonError, RefusalCode,
};

/// A ready pane-a, on a daemon that runs chats when `chat`, with the
/// window's requests recorded instead of sent.
fn window(
    cx: &mut TestAppContext,
    chat: bool,
) -> (
    Entity<SnapshotView>,
    &mut VisualTestContext,
    mpsc::Receiver<browser::Command>,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            ready_pane(view, false);
            view.input_interrupted = false;
            view.browser_state.chat_workspace = chat.then(|| "fixture".into());
            view.chat.new_chat.sent = Some(Vec::new());
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    (view, cx, receiver)
}

fn sent(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Vec<ChatCreate> {
    view.update(cx, |view, _| {
        std::mem::take(view.chat.new_chat.sent.as_mut().unwrap())
    })
}

fn beside_pane_a() -> Vec<ChatCreate> {
    vec![ChatCreate {
        workspace_name: "fixture".into(),
        pane: "pane-a".into(),
    }]
}

/// Lets the request go out again, as an answer does.
fn answer(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    result: Result<CreatedChat, ChatCreateError>,
) {
    cx.update(|_, cx| view.update(cx, |view, cx| view.new_chat_answered(result, cx)));
}

fn chat_rows(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> usize {
    view.read_with(cx, |view, _| {
        command_rows(&view.browser_state, "new chat")
            .iter()
            .filter(|row| {
                matches!(
                    row.target,
                    Target::PaneAction {
                        action: crate::tmux_snapshot::picker::pane_commands::Action::NewChat,
                        ..
                    }
                )
            })
            .count()
    })
}

#[gpui::test]
fn the_palette_starts_a_chat_beside_the_focused_pane(cx: &mut TestAppContext) {
    let (view, cx, receiver) = window(cx, true);
    assert_eq!(chat_rows(&view, cx), 1, "the palette lists New chat");
    let label = view.read_with(cx, |view, _| {
        command_rows(&view.browser_state, "new chat")
            .into_iter()
            .find(|row| {
                matches!(
                    row.target,
                    Target::PaneAction {
                        action: crate::tmux_snapshot::picker::pane_commands::Action::NewChat,
                        ..
                    }
                )
            })
            .map(|row| row.label)
    });
    assert_eq!(label.as_deref(), Some("New chat"));
    cx.simulate_keystrokes("f5");
    cx.simulate_input("new chat");
    cx.simulate_keystrokes("enter");
    assert_eq!(sent(&view, cx), beside_pane_a());
    view.read_with(cx, |view, _| {
        assert!(view.picker.is_none(), "the palette closes")
    });
    assert!(receiver.try_recv().is_err(), "no terminal or pane command");
}

#[gpui::test]
fn the_shortcut_and_the_menu_bar_item_start_the_same_chat(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = window(cx, true);
    cx.simulate_keystrokes("cmd-shift-n");
    assert_eq!(sent(&view, cx), beside_pane_a(), "⌘⇧N");
    answer(&view, cx, Err(ChatCreateError::Status(400)));
    cx.update(|window, cx| window.draw(cx).clear(cx));
    let carried = menus()
        .iter()
        .filter(|menu| menu.name.as_ref() == "Pane")
        .flat_map(|menu| &menu.items)
        .find_map(|item| match item {
            MenuItem::Action { name, action, .. } if name.as_ref() == "New Chat" => {
                Some(action.boxed_clone())
            }
            _ => None,
        })
        .unwrap();
    assert!(carried.partial_eq(&NewChat));
    assert!(cx.update(|window, cx| window.is_action_available(&NewChat, cx)));
    cx.update(|window, cx| window.dispatch_action(carried, cx));
    cx.run_until_parked();
    assert_eq!(sent(&view, cx), beside_pane_a(), "the menu item");
}

#[gpui::test]
fn one_chat_starts_at_a_time(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = window(cx, true);
    cx.simulate_keystrokes("cmd-shift-n");
    cx.simulate_keystrokes("cmd-shift-n");
    assert_eq!(sent(&view, cx), beside_pane_a(), "the second waits");
    answer(
        &view,
        cx,
        Ok(CreatedChat {
            chat_id: ChatId::try_from("chat_abcdefABCD12".to_owned()).unwrap(),
            semantic_pane_id: "pane-chat".into(),
            pane: "%4".into(),
            session: "$1".into(),
            window: "@1".into(),
        }),
    );
    cx.simulate_keystrokes("cmd-shift-n");
    assert_eq!(
        sent(&view, cx),
        beside_pane_a(),
        "free again after the answer"
    );
}

#[gpui::test]
fn where_the_daemon_runs_no_chats_new_chat_is_hidden_and_inert(cx: &mut TestAppContext) {
    let (view, cx, receiver) = window(cx, false);
    assert_eq!(chat_rows(&view, cx), 0, "not in the palette");
    assert!(
        !cx.update(|window, cx| window.is_action_available(&NewChat, cx)),
        "the menu bar item is greyed out"
    );
    cx.simulate_keystrokes("cmd-shift-n");
    cx.update(|window, cx| window.dispatch_action(Box::new(NewChat), cx));
    cx.run_until_parked();
    assert!(sent(&view, cx).is_empty(), "nothing is asked");
    assert!(receiver.try_recv().is_err());
    view.read_with(cx, |view, _| {
        assert!(view.pointer.moving.toast.is_none(), "and nothing is said")
    });
}

#[gpui::test]
fn a_refusal_says_why_in_the_toast(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = window(cx, true);
    let toast = |view: &Entity<SnapshotView>, cx: &mut VisualTestContext| {
        view.read_with(cx, |view, _| {
            view.pointer
                .moving
                .toast
                .as_ref()
                .map(|t| t.text.to_string())
        })
    };
    for (error, said) in [
        (
            ChatCreateError::Refused {
                code: RefusalCode::HarnessUnavailable,
                message: "Claude Code is not installed on this machine.".into(),
            },
            "Claude Code is not installed on this machine. Run tmux-ide doctor --agents.",
        ),
        (
            ChatCreateError::Refused {
                code: RefusalCode::PaneCreationFailed,
                message: "tmux could not split the pane.".into(),
            },
            "tmux could not split the pane.",
        ),
        (
            ChatCreateError::Uncertain {
                operation_id: uuid::Uuid::new_v4(),
                source: DaemonError::ResourceFormat,
            },
            "The chat may have started. Check the session before you try again.",
        ),
    ] {
        cx.simulate_keystrokes("cmd-shift-n");
        assert_eq!(sent(&view, cx), beside_pane_a());
        answer(&view, cx, Err(error));
        assert_eq!(toast(&view, cx).as_deref(), Some(said));
        view.read_with(cx, |view, _| {
            assert!(
                view.chat.new_chat.landing().is_none(),
                "a refusal lands nowhere"
            )
        });
    }
}
