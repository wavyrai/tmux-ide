//! Starting a chat (#922), as any entry calls it: one request at the
//! captured pane with the placement asked for, only where the window's
//! daemon runs chats, and a refusal says why in the toast.
use super::*;
use crate::tmux_snapshot::pane_actions;
use herdr_client::tmux_daemon::{
    ChatCreate, ChatCreateError, ChatId, ChatPlacement, CreatedChat, Error as DaemonError,
    RefusalCode,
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

/// Starts a chat at the selected pane, as the picker does.
fn start(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    placement: ChatPlacement,
) -> bool {
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let target = pane_actions::Target::capture(&view.browser_state).unwrap();
            view.start_new_chat(&target, placement, cx)
        })
    })
}

fn sent(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Vec<ChatCreate> {
    view.update(cx, |view, _| {
        std::mem::take(view.chat.new_chat.sent.as_mut().unwrap())
    })
}

fn at_pane_a(placement: ChatPlacement) -> Vec<ChatCreate> {
    vec![ChatCreate {
        workspace_name: "fixture".into(),
        pane: "pane-a".into(),
        placement,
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

#[gpui::test]
fn a_chat_starts_at_the_captured_pane_where_asked(cx: &mut TestAppContext) {
    let (view, cx, receiver) = window(cx, true);
    for placement in [ChatPlacement::Here, ChatPlacement::Right] {
        assert!(start(&view, cx, placement));
        assert_eq!(sent(&view, cx), at_pane_a(placement));
        answer(&view, cx, Err(ChatCreateError::Status(400)));
    }
    assert!(receiver.try_recv().is_err(), "no terminal or pane command");
}

#[gpui::test]
fn one_chat_starts_at_a_time(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = window(cx, true);
    assert!(start(&view, cx, ChatPlacement::Here));
    assert!(!start(&view, cx, ChatPlacement::Here), "the second waits");
    assert_eq!(sent(&view, cx), at_pane_a(ChatPlacement::Here));
    answer(
        &view,
        cx,
        Ok(CreatedChat {
            chat_id: ChatId::try_from("chat_abcdefABCD12".to_owned()).unwrap(),
            semantic_pane_id: "pane-a".into(),
            pane: "%4".into(),
            session: "$1".into(),
            window: "@1".into(),
        }),
    );
    assert!(
        start(&view, cx, ChatPlacement::Here),
        "free again after the answer"
    );
    assert_eq!(sent(&view, cx), at_pane_a(ChatPlacement::Here));
}

#[gpui::test]
fn where_the_daemon_runs_no_chats_nothing_is_asked(cx: &mut TestAppContext) {
    let (view, cx, receiver) = window(cx, false);
    assert!(!start(&view, cx, ChatPlacement::Here));
    assert!(sent(&view, cx).is_empty());
    assert!(receiver.try_recv().is_err());
    view.read_with(cx, |view, _| {
        assert!(view.pointer.moving.toast.is_none(), "and nothing is said")
    });
}

#[gpui::test]
fn a_stale_target_asks_nothing(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = window(cx, true);
    let started = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let target = pane_actions::Target::capture(&view.browser_state).unwrap();
            view.browser_state.pane_actions.as_mut().unwrap().token = "replacement".into();
            view.start_new_chat(&target, ChatPlacement::Here, cx)
        })
    });
    assert!(!started);
    assert!(sent(&view, cx).is_empty());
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
        assert!(start(&view, cx, ChatPlacement::Here));
        assert_eq!(sent(&view, cx), at_pane_a(ChatPlacement::Here));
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

/// New chat is offered only in a workspace, even when the open route's
/// daemon runs chats (A13): Home has no pane to start one at.
#[test]
fn new_chat_is_offered_only_in_a_workspace() {
    use crate::tmux_snapshot::chat::new_chat::offered;
    let mut state = browser::State {
        chat_workspace: Some("fixture".into()),
        surface: browser::Surface::Workspace,
        ..Default::default()
    };
    assert!(offered(&state));
    state.surface = browser::Surface::Home;
    assert!(!offered(&state));
    state.surface = browser::Surface::Workspace;
    state.chat_workspace = None;
    assert!(!offered(&state));
}
