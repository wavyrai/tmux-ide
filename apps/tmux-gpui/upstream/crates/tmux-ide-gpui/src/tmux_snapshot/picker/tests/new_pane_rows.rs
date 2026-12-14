//! ⌘K "new" (#922): the new-pane rows, where they go (Tab changes it), and
//! a choice that makes the pane at once.
use super::*;

fn labels(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Vec<String> {
    view.read_with(cx, |view, _| {
        view.picker
            .as_ref()
            .unwrap()
            .rows
            .iter()
            .filter(|row| matches!(row.target, Target::NewPane { .. }))
            .map(|row| row.label.clone())
            .collect()
    })
}

#[gpui::test]
fn new_in_the_palette_offers_the_pane_kinds_and_tab_changes_where(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.update(|window, cx| {
        view.update(cx, |view, _| {
            ready_pane(view, false);
            view.input_interrupted = false;
            view.browser_state.chat_workspace = Some("fixture".into());
        });
        window.draw(cx).clear(cx);
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("cmd-k");
    cx.simulate_input("n");
    cx.simulate_keystrokes("backspace");
    assert!(labels(&view, cx).is_empty(), "nothing new is asked yet");
    cx.simulate_input("new");
    assert_eq!(
        labels(&view, cx),
        vec![
            "New pane · terminal, right (⇥ changes where)",
            "New pane · chat with an agent, right (⇥ changes where)",
            "New pane · agent in a terminal, right (⇥ changes where)",
        ]
    );
    cx.simulate_keystrokes("tab");
    assert!(labels(&view, cx)[0].contains("terminal, below"));
    cx.simulate_keystrokes("tab");
    assert!(labels(&view, cx)[0].contains("terminal, in a new window"));
    cx.simulate_keystrokes("tab");
    assert!(labels(&view, cx)[0].contains("terminal, right"));
    view.update(cx, |view, _| view.browser_state.chat_workspace = None);
    cx.simulate_input(" ");
    assert_eq!(labels(&view, cx).len(), 2, "no chat where chats don't run");
    cx.simulate_keystrokes("enter");
    assert_eq!(
        serde_json::to_value(receiver.try_recv().unwrap()).unwrap(),
        serde_json::json!({"type":"pane-action","request":7,"id":"pane-a","token":"312b2c16-a13d-4411-82e5-1fdb58adab92","action":"split","direction":"right"})
    );
    view.read_with(cx, |view, _| assert!(view.picker.is_none()));
}
