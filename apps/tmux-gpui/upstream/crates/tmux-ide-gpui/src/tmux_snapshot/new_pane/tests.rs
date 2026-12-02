//! The new-pane picker (#922) in the app's window: a split the app makes
//! marks its new pane, the picker paints over it and takes its keys, and
//! each choice leaves the pane as the user asked.
#![allow(clippy::unwrap_used)]
use super::{
    picker::{Row, Step},
    *,
};
use crate::tmux_snapshot::{
    browser::{PaneActions, PaneSplit},
    chat::tests::{Open, draw, inputs, open},
};
use core::prelude::v1::test;
use herdr_client::{
    tmux_daemon::{ChatCreate, ChatHarness, ChatId},
    tmux_topology::ChatBadge,
};

const TOKEN: &str = "312b2c16-a13d-4411-82e5-1fdb58adab92";

/// The window with pane-a selected and ready, its pane actions published,
/// on a daemon that runs chats; chat requests are recorded, not sent.
fn window(cx: &mut TestAppContext) -> Open<'_> {
    let open = open(cx, false);
    open.cx.update(|_, cx| {
        open.view.update(cx, |view, cx| {
            view.browser_state.pane_actions = Some(PaneActions {
                token: TOKEN.into(),
                id: "pane-a".into(),
                zoomed: false,
            });
            view.browser_state.chat_workspace = Some("fixture".into());
            view.browser_state.input_targets = ["pane-a", "pane-b"]
                .into_iter()
                .map(|id| crate::tmux_snapshot::pending_input::Target {
                    id: id.into(),
                    token: "a".repeat(64),
                })
                .collect();
            view.chat.new_chat.sent = Some(Vec::new());
            view.new_pane.skip = super::super::opaque_window::Setting::load(None);
            cx.notify();
        })
    });
    draw(open.cx);
    open
}

/// The worker's answer to a split: the receipt names pane-b, and the
/// re-issued stream is up on it.
fn split_lands(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.pane_split = Some(PaneSplit {
                nonce: uuid::Uuid::new_v4(),
                created: Some("pane-b".into()),
            });
            state.selected_pane = Some("pane-b".into());
            state.input_ready = true;
            state.pane_actions = Some(PaneActions {
                token: TOKEN.into(),
                id: "pane-b".into(),
                zoomed: false,
            });
            view.apply_browser_state(Some(state), cx);
        })
    });
    draw(cx);
}

fn marked(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Vec<String> {
    view.read_with(cx, |view, _| {
        view.browser_state.new_panes.keys().cloned().collect()
    })
}

fn picker(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> Option<(String, Step)> {
    cx.update(|_, cx| {
        let view = view.read(cx);
        let panel = view.panels.get("pane-b")?;
        let panel = panel.as_any().downcast_ref::<PickerPanel>()?;
        let body = panel.body_entity().read(cx);
        Some((body.query.clone(), body.step))
    })
}

fn split_and_land(open: &mut Open<'_>, key: &str) {
    open.cx.simulate_keystrokes(key);
    split_lands(&open.view, open.cx);
}

#[gpui::test]
fn a_split_opens_the_picker_and_esc_leaves_the_shell(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
    assert_eq!(picker(&view, cx), Some((String::new(), Step::List)));
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("escape");
    draw(cx);
    assert!(marked(&view, cx).is_empty(), "Esc leaves a plain terminal");
    assert_eq!(picker(&view, cx), None);
    assert_eq!(
        inputs(&receiver),
        Vec::<String>::new(),
        "nothing typed into it"
    );
}

#[gpui::test]
fn alt_and_the_setting_skip_the_picker(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-alt-d");
    assert!(marked(&open.view, open.cx).is_empty(), "⌥ splits plainly");
    let mut open = window(cx);
    open.cx.update(|_, cx| {
        open.view
            .update(cx, |view, _| view.new_pane.skip.enabled = true)
    });
    split_and_land(&mut open, "cmd-d");
    assert!(marked(&open.view, open.cx).is_empty(), "the setting is off");
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-shift-d");
    assert_eq!(marked(&open.view, open.cx), vec!["pane-b"], "⇧⌘D asks too");
}

#[gpui::test]
fn a_typed_command_runs_in_the_new_shell(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("p n p m space d e v");
    assert_eq!(picker(&view, cx).unwrap().0, "pnpm dev");
    cx.update(|_, cx| {
        let rows = picker::rows("pnpm dev");
        assert_eq!(rows[0], Row::Run("pnpm dev".into()));
        let _ = cx;
    });
    cx.simulate_keystrokes("enter");
    draw(cx);
    assert!(marked(&view, cx).is_empty());
    assert_eq!(
        inputs(&receiver),
        vec![
            r#"pane-b:Text("pnpm dev")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ]
    );
}

#[gpui::test]
fn keys_typed_before_the_picker_appears_are_its_text(cx: &mut TestAppContext) {
    let open = window(cx);
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.simulate_keystrokes("cmd-d");
    cx.simulate_keystrokes("l s");
    split_lands(&view, cx);
    assert_eq!(picker(&view, cx).unwrap().0, "ls");
    assert_eq!(
        inputs(&receiver),
        Vec::<String>::new(),
        "not sent to the shell"
    );
}

#[gpui::test]
fn number_keys_pick_a_row(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("3");
    draw(cx);
    assert!(marked(&view, cx).is_empty());
    assert_eq!(
        inputs(&receiver),
        vec![
            r#"pane-b:Text("claude")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ],
        "3 is Agent in a terminal"
    );
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("1");
    draw(cx);
    assert!(marked(&view, cx).is_empty(), "1 is Terminal");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

#[gpui::test]
fn chat_asks_which_agent_then_starts_in_the_pane_itself(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    cx.simulate_keystrokes("2");
    assert_eq!(picker(&view, cx).unwrap().1, Step::Agent);
    cx.simulate_keystrokes("escape");
    assert_eq!(picker(&view, cx).unwrap().1, Step::List, "Esc goes back");
    cx.simulate_keystrokes("down enter");
    assert_eq!(picker(&view, cx).unwrap().1, Step::Agent);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let sent = view.update(cx, |view, _| {
        std::mem::take(view.chat.new_chat.sent.as_mut().unwrap())
    });
    assert_eq!(
        sent,
        vec![ChatCreate {
            workspace_name: "fixture".into(),
            pane: "pane-b".into(),
            placement: ChatPlacement::Here,
        }]
    );
    assert_eq!(
        marked(&view, cx),
        vec!["pane-b"],
        "the picker waits for the chat"
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.chat_panes.insert(
                "pane-b".into(),
                ChatBadge {
                    chat_id: ChatId::try_from("chat_started00001".to_owned()).unwrap(),
                    harness: ChatHarness::ClaudeCode,
                },
            );
            cx.notify();
        })
    });
    draw(cx);
    assert!(marked(&view, cx).is_empty(), "the chat takes the pane over");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

#[gpui::test]
fn leaving_the_new_pane_leaves_its_shell(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.browser_state.selected_pane = Some("pane-a".into());
            cx.notify();
        })
    });
    draw(cx);
    assert!(marked(&view, cx).is_empty());
}

#[test]
fn rows_filter_by_words_and_text_that_matches_nothing_runs() {
    assert_eq!(
        picker::rows(""),
        vec![Row::Terminal, Row::Chat, Row::AgentInTerminal]
    );
    assert_eq!(picker::rows("chat"), vec![Row::Chat]);
    assert_eq!(picker::rows("AGENT"), vec![Row::Chat, Row::AgentInTerminal]);
    assert_eq!(
        picker::rows("  cargo test "),
        vec![Row::Run("cargo test".into()), Row::Terminal]
    );
}

#[test]
fn the_palette_turns_the_picker_off_and_on() {
    use crate::tmux_snapshot::picker::commands::{Action, new_pane_rows};
    let row = |asks, query| {
        new_pane_rows(asks, query)
            .into_iter()
            .map(|row| (row.label().to_owned(), row.command()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        row(true, ""),
        vec![(
            "Stop asking what a new pane should be".to_owned(),
            Some(Action::NewPaneAsks(false))
        )]
    );
    assert_eq!(
        row(false, "new pane"),
        vec![(
            "Ask what a new pane should be".to_owned(),
            Some(Action::NewPaneAsks(true))
        )]
    );
    assert!(row(true, "zzz").is_empty());
}
