//! New chat in the pane header menu (#922): shown with its key where the
//! window's daemon runs chats, after Split pane down; chosen by click or
//! ⌘⇧N, it asks for one chat beside the menu's pane and closes the menu.
use super::*;
use bezel_ui::menu::Item;
use herdr_client::tmux_daemon::ChatCreate;

fn menu_view(
    cx: &mut TestAppContext,
    chat: bool,
) -> (
    Entity<SnapshotView>,
    &mut VisualTestContext,
    mpsc::Receiver<browser::Command>,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(900.), px(600.)));
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.chat_workspace = chat.then(|| "fixture".into());
            view.chat.new_chat.sent = Some(Vec::new());
            view.open_pane_actions(window, cx);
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

fn items(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Vec<Item> {
    view.read_with(cx, |view, _| view.pane_actions.as_ref().unwrap().items())
}

#[gpui::test]
fn the_menu_shows_new_chat_with_its_key_after_the_splits(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = menu_view(cx, true);
    let items = items(&view, cx);
    assert_eq!(
        items[6],
        Item::action("Split pane down").with_keystroke("⌘⇧D")
    );
    assert_eq!(items[7], Item::action("New chat").with_keystroke("⌘⇧N"));
    assert_eq!(items[8], Item::Separator);
    let button = cx.debug_bounds("pane-actions/New chat").unwrap();
    cx.simulate_click(button.center(), Modifiers::default());
    assert_eq!(
        sent(&view, cx),
        vec![ChatCreate {
            workspace_name: "fixture".into(),
            pane: "pane-a".into()
        }]
    );
    view.read_with(cx, |view, _| {
        assert!(view.pane_actions.is_none(), "the menu closes")
    });
}

#[gpui::test]
fn the_new_chat_key_works_in_the_open_menu(cx: &mut TestAppContext) {
    let (view, cx, receiver) = menu_view(cx, true);
    cx.simulate_keystrokes("cmd-shift-n");
    assert_eq!(
        sent(&view, cx),
        vec![ChatCreate {
            workspace_name: "fixture".into(),
            pane: "pane-a".into()
        }]
    );
    assert!(receiver.try_recv().is_err(), "no pane action goes out");
}

#[gpui::test]
fn without_chats_the_menu_has_no_new_chat_and_focus_keeps_its_place(cx: &mut TestAppContext) {
    let (view, cx, _receiver) = menu_view(cx, false);
    let items = items(&view, cx);
    assert!(
        !items.contains(&Item::action("New chat").with_keystroke("⌘⇧N")),
        "hidden"
    );
    assert_eq!(items[7], Item::Separator);
    assert_eq!(
        items[8],
        Item::action("Focus pane left").with_keystroke("⌘⌥←")
    );
    cx.simulate_keystrokes("cmd-shift-n");
    assert!(sent(&view, cx).is_empty(), "the key does nothing");
}

/// pane-a with pane-l to its left, its menu open with New chat in it.
fn menu_with_left_neighbour(
    cx: &mut TestAppContext,
) -> (
    Entity<SnapshotView>,
    &mut VisualTestContext,
    mpsc::Receiver<browser::Command>,
) {
    let (view, cx, receiver) = menu_view(cx, true);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.regions = serde_json::from_str(
                r#"[{"id":"pane-a","left":6,"top":0,"width":5,"height":4},
                    {"id":"pane-l","left":0,"top":0,"width":5,"height":4}]"#,
            )
            .unwrap();
            view.browser_state.panes.push(choice("pane-l", "Left"));
            view.open_pane_actions(window, cx);
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    (view, cx, receiver)
}

fn selected(receiver: &mpsc::Receiver<browser::Command>) -> Vec<String> {
    receiver
        .try_iter()
        .filter_map(|c| match c {
            browser::Command::Pane { id, .. } => Some(id),
            _ => None,
        })
        .collect()
}

#[gpui::test]
fn with_new_chat_in_the_menu_the_focus_key_still_moves(cx: &mut TestAppContext) {
    let (view, cx, receiver) = menu_with_left_neighbour(cx);
    cx.simulate_keystrokes("cmd-alt-left");
    assert_eq!(selected(&receiver), vec!["pane-l"]);
    assert!(sent(&view, cx).is_empty(), "no chat");
}

#[gpui::test]
fn with_new_chat_in_the_menu_each_focus_item_still_moves(cx: &mut TestAppContext) {
    let (view, cx, receiver) = menu_with_left_neighbour(cx);
    let item = cx.debug_bounds("pane-actions/Focus pane left").unwrap();
    cx.simulate_click(item.center(), Modifiers::default());
    assert_eq!(selected(&receiver), vec!["pane-l"]);
    assert!(sent(&view, cx).is_empty(), "no chat");
}
