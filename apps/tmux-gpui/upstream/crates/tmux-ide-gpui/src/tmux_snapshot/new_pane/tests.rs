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
            // The split re-issues the stream: it goes away first.
            let mut gone = view.browser_state.clone();
            gone.request = view.browser_request;
            gone.input_ready = false;
            view.apply_browser_state(Some(gone), cx);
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
    for (key, skip, direction, asks) in [
        ("cmd-alt-d", false, "right", false),
        ("cmd-alt-shift-d", false, "down", false),
        ("cmd-d", true, "right", false),
        ("cmd-shift-d", false, "down", true),
    ] {
        let open = window(cx);
        let Open {
            view, receiver, cx, ..
        } = open;
        view.update(cx, |view, _| view.new_pane.skip.enabled = skip);
        receiver.try_iter().for_each(drop);
        cx.simulate_keystrokes(key);
        assert_eq!(
            pane_actions(&receiver),
            vec![serde_json::json!({"action":"split","direction":direction})],
            "{key} splits"
        );
        split_lands(&view, cx);
        let want: Vec<String> = if asks { vec!["pane-b".into()] } else { vec![] };
        assert_eq!(marked(&view, cx), want, "{key}, setting off: {skip}");
    }
}

/// An older split's answer, still in the state, marks nothing: only this
/// split's receipt names its pane.
#[gpui::test]
fn only_this_splits_receipt_marks_a_pane(cx: &mut TestAppContext) {
    let open = window(cx);
    let Open { view, cx, .. } = open;
    let old = PaneSplit {
        nonce: uuid::Uuid::new_v4(),
        created: Some("pane-b".into()),
    };
    view.update(cx, |view, _| {
        view.browser_state.pane_split = Some(old.clone())
    });
    cx.simulate_keystrokes("cmd-d");
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.pane_split = Some(old.clone());
            view.apply_browser_state(Some(state), cx);
        })
    });
    assert!(marked(&view, cx).is_empty());
}

#[gpui::test]
fn a_digit_after_text_is_text(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    // "t" matches every row: a digit after it is still text, not a pick.
    cx.simulate_keystrokes("t 1");
    assert_eq!(picker(&view, cx).unwrap().0, "t1");
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
}

/// A choice that arrives for a pane that is no longer selected types
/// nothing: the line would go to the selected pane instead.
#[gpui::test]
fn a_choice_for_a_pane_not_selected_does_nothing(cx: &mut TestAppContext) {
    let open = window(cx);
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.browser_state
                .new_panes
                .insert("pane-b".into(), Seed::default());
            view.choose_new_pane("pane-b", Choice::Run("ls".into()), window, cx);
        })
    });
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
}

/// The worker's publications never carry the marks: the window keeps them.
#[gpui::test]
fn a_new_publication_keeps_the_picker(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.new_panes.clear();
            state.pane_split = None;
            view.apply_browser_state(Some(state), cx);
        })
    });
    draw(cx);
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
}

/// A pane the palette split runs its command only once its shell takes
/// input.
#[gpui::test]
fn the_palettes_command_waits_for_the_new_shell(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::picker::new_pane_rows::{Kind as K, Place};
    let open = window(cx);
    let Open {
        view, receiver, cx, ..
    } = open;
    palette_choice(&view, cx, K::AgentInTerminal, Place::Right);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.pane_split = Some(PaneSplit {
                nonce: uuid::Uuid::new_v4(),
                created: Some("pane-b".into()),
            });
            state.selected_pane = Some("pane-b".into());
            state.input_ready = false;
            view.apply_browser_state(Some(state), cx);
        })
    });
    draw(cx);
    cx.run_until_parked();
    assert_eq!(
        inputs(&receiver),
        Vec::<String>::new(),
        "not before it is ready"
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.input_ready = true;
            view.apply_browser_state(Some(state), cx);
        })
    });
    draw(cx);
    cx.run_until_parked();
    assert_eq!(
        inputs(&receiver),
        vec![
            r#"pane-b:Text("claude")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ]
    );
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
    // The worker publishes the chat's badge on the pane.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.chat_panes.insert(
                "pane-b".into(),
                ChatBadge {
                    chat_id: ChatId::try_from("chat_started00001".to_owned()).unwrap(),
                    harness: ChatHarness::ClaudeCode,
                },
            );
            view.apply_browser_state(Some(state), cx);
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
    // The worker's publication after the user selected pane-a: the marks
    // settle there, not while the window draws (review of #517, N5).
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.selected_pane = Some("pane-a".into());
            view.apply_browser_state(Some(state), cx);
        })
    });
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

/// A "New pane" row of ⌘K, chosen on pane-a.
fn palette_choice(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    kind: crate::tmux_snapshot::picker::new_pane_rows::Kind,
    place: crate::tmux_snapshot::picker::new_pane_rows::Place,
) {
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let target =
                crate::tmux_snapshot::pane_actions::Target::capture(&view.browser_state).unwrap();
            view.choose_palette_new_pane(&target, kind, place, window, cx);
        })
    });
}

fn pane_actions(receiver: &std::sync::mpsc::Receiver<browser::Command>) -> Vec<serde_json::Value> {
    receiver
        .try_iter()
        .filter(|c| matches!(c, browser::Command::PaneAction { .. }))
        .map(|c| {
            let mut value = serde_json::to_value(c).unwrap();
            let object = value.as_object_mut().unwrap();
            for key in ["type", "request", "id", "token"] {
                object.remove(key);
            }
            value
        })
        .collect()
}

#[gpui::test]
fn the_palette_makes_the_pane_and_does_the_choice_without_the_picker(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::picker::new_pane_rows::{Kind as K, Place};
    let open = window(cx);
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    palette_choice(&view, cx, K::AgentInTerminal, Place::Below);
    assert_eq!(
        pane_actions(&receiver),
        vec![serde_json::json!({"action":"split","direction":"down"})]
    );
    split_lands(&view, cx);
    draw(cx);
    cx.run_until_parked();
    assert!(marked(&view, cx).is_empty(), "no picker");
    assert_eq!(
        inputs(&receiver),
        vec![
            r#"pane-b:Text("claude")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ]
    );
    let open = window(cx);
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    palette_choice(&view, cx, K::Terminal, Place::Right);
    assert_eq!(
        pane_actions(&receiver),
        vec![serde_json::json!({"action":"split","direction":"right"})]
    );
    split_lands(&view, cx);
    assert!(marked(&view, cx).is_empty(), "a plain terminal");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    for (kind, action) in [
        (K::Terminal, serde_json::json!({"action":"new-window"})),
        (
            K::AgentInTerminal,
            serde_json::json!({"action":"new-agent","name":"Claude Code","harness":"claude"}),
        ),
    ] {
        let open = window(cx);
        let Open {
            view, receiver, cx, ..
        } = open;
        receiver.try_iter().for_each(drop);
        palette_choice(&view, cx, kind, Place::Window);
        assert_eq!(pane_actions(&receiver), vec![action]);
    }
}

#[gpui::test]
fn a_chat_from_the_palette_is_placed_by_the_daemon(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::picker::new_pane_rows::{Kind as K, Place};
    for (place, placement) in [
        (Place::Right, ChatPlacement::Right),
        (Place::Below, ChatPlacement::Down),
        (Place::Window, ChatPlacement::Window),
    ] {
        let open = window(cx);
        let Open {
            view, receiver, cx, ..
        } = open;
        receiver.try_iter().for_each(drop);
        palette_choice(&view, cx, K::Chat, place);
        let sent = view.update(cx, |view, _| {
            std::mem::take(view.chat.new_chat.sent.as_mut().unwrap())
        });
        assert_eq!(
            sent,
            vec![ChatCreate {
                workspace_name: "fixture".into(),
                pane: "pane-a".into(),
                placement,
            }]
        );
        assert!(pane_actions(&receiver).is_empty(), "the daemon splits");
    }
}

#[path = "hold_tests.rs"]
mod hold;

/// K3: ⌥-click on a header's split button splits without the picker; a
/// plain click asks.
#[gpui::test]
fn an_option_click_on_the_split_button_skips_the_picker(cx: &mut TestAppContext) {
    for (alt, asks) in [(true, false), (false, true)] {
        let Open {
            view, receiver, cx, ..
        } = window(cx);
        receiver.try_iter().for_each(drop);
        let button = cx.debug_bounds("pane-split-right:pane-a").unwrap();
        cx.simulate_click(
            button.center(),
            Modifiers {
                alt,
                ..Default::default()
            },
        );
        assert_eq!(
            pane_actions(&receiver),
            vec![serde_json::json!({"action":"split","direction":"right"})],
            "alt: {alt}"
        );
        split_lands(&view, cx);
        let want: Vec<String> = if asks { vec!["pane-b".into()] } else { vec![] };
        assert_eq!(marked(&view, cx), want, "alt: {alt}");
    }
}

/// N3: ⌥ on a click that splits nothing is not kept for the next split.
#[gpui::test]
fn a_stale_option_never_skips_the_next_split(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    let close = cx.debug_bounds("pane-close:pane-a").unwrap();
    cx.simulate_click(
        close.center(),
        Modifiers {
            alt: true,
            ..Default::default()
        },
    );
    cx.simulate_keystrokes("escape");
    draw(cx);
    cx.simulate_keystrokes("f5");
    cx.simulate_input("split right");
    cx.simulate_keystrokes("enter");
    assert_eq!(
        pane_actions(&receiver),
        vec![serde_json::json!({"action":"split","direction":"right"})]
    );
    split_lands(&view, cx);
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
}

/// N1: on a daemon that runs no chats, the chat step says so and asks for
/// nothing.
#[gpui::test]
fn without_chats_start_chat_says_why(cx: &mut TestAppContext) {
    let mut open = window(cx);
    open.cx.update(|_, cx| {
        open.view
            .update(cx, |view, _| view.browser_state.chat_workspace = None)
    });
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    cx.simulate_keystrokes("2");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let (sent, toast) = view.update(cx, |view, _| {
        (
            std::mem::take(view.chat.new_chat.sent.as_mut().unwrap()),
            view.pointer
                .moving
                .toast
                .as_ref()
                .map(|t| t.text.to_string()),
        )
    });
    assert!(sent.is_empty());
    assert_eq!(
        toast.as_deref(),
        Some("This machine's daemon does not run agent chats.")
    );
}

/// N2: control characters never enter the picker's text, and Backspace
/// puts the cursor back on the first row.
#[gpui::test]
fn picker_text_takes_no_control_characters_and_backspace_resets_the_row(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    cx.simulate_keystrokes("a tab ctrl-x b");
    assert_eq!(picker(&view, cx).unwrap().0, "ab");
    // A key whose text has a control character in it types nothing.
    cx.update(|window, cx| {
        let view = view.read(cx);
        let panel = view.panels.get("pane-b").unwrap();
        let panel = panel.as_any().downcast_ref::<PickerPanel>().unwrap();
        let body = panel.body_entity().clone();
        let mut keystroke = Keystroke::parse("x").unwrap();
        keystroke.key_char = Some("x\u{7}".into());
        let event = KeyDownEvent {
            keystroke,
            is_held: false,
            prefer_character_input: false,
            layout: None,
        };
        body.update(cx, |picker, cx| picker.key(&event, window, cx));
    });
    assert_eq!(picker(&view, cx).unwrap().0, "ab");
    // "t" starts "Terminal" and "terminal" in "Agent in a terminal".
    cx.simulate_keystrokes("backspace backspace t down");
    assert_eq!(cursor(&view, cx), 1);
    cx.simulate_keystrokes("backspace");
    assert_eq!(cursor(&view, cx), 0);
    // A Control chord is not the picker's: Ctrl+Esc and Ctrl+Return choose nothing.
    cx.simulate_keystrokes("ctrl-escape ctrl-enter");
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
}

fn cursor(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> usize {
    cx.update(|_, cx| {
        let view = view.read(cx);
        let panel = view.panels.get("pane-b").unwrap();
        let panel = panel.as_any().downcast_ref::<PickerPanel>().unwrap();
        panel.body_entity().read(cx).cursor
    })
}

/// S1, S2: turning the picker off saves "skip" and applies it; a reload
/// reads it back; turning it on again saves and reloads the other way.
#[gpui::test]
fn the_setting_saves_and_reloads(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gpui-new-pane-skip.json");
    let Open { view, cx, .. } = window(cx);
    view.update(cx, |view, _| {
        view.new_pane.skip_path = Some(path.clone());
        view.new_pane.skip = super::super::opaque_window::Setting::load(Some(path.clone()));
    });
    assert!(
        view.read_with(cx, |view, _| view.new_pane_asks()),
        "on by default"
    );
    for ask in [false, true] {
        view.update(cx, |view, cx| view.set_new_pane_asks(ask, cx));
        cx.run_until_parked();
        assert_eq!(view.read_with(cx, |view, _| view.new_pane_asks()), ask);
        let reloaded = super::super::opaque_window::Setting::load(Some(path.clone()));
        assert_eq!(reloaded.enabled, !ask, "the file says skip: {}", !ask);
    }
}

/// N4: the picker says where the pane went, and the chat step's title is
/// "New chat", as the approved mockup has them.
#[gpui::test]
fn the_picker_says_where_and_the_chat_step_is_a_new_chat(cx: &mut TestAppContext) {
    for (key, place) in [
        ("cmd-d", "Right of pane-a"),
        ("cmd-shift-d", "Below pane-a"),
    ] {
        let mut open = window(cx);
        split_and_land(&mut open, key);
        let Open { view, cx, .. } = open;
        let body = |view: &Entity<SnapshotView>, cx: &mut VisualTestContext| {
            cx.update(|_, cx| {
                let view = view.read(cx);
                let panel = view.panels.get("pane-b").unwrap();
                let panel = panel.as_any().downcast_ref::<PickerPanel>().unwrap();
                let body = panel.body_entity().read(cx);
                (body.where_line(), body.title())
            })
        };
        assert_eq!(body(&view, cx), (format!("{place} · This Mac"), "New pane"));
        cx.simulate_keystrokes("2");
        assert_eq!(body(&view, cx).1, "New chat");
    }
}

/// N3: ⌥ counts for its own split only: the next split, from F5, asks.
#[gpui::test]
fn an_option_split_leaves_no_option_for_the_next_one(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-alt-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    assert!(marked(&view, cx).is_empty());
    // pane-b now offers its own pane actions.
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("f5");
    cx.simulate_input("split down");
    cx.simulate_keystrokes("enter");
    assert_eq!(
        pane_actions(&receiver),
        vec![serde_json::json!({"action":"split","direction":"down"})]
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            state.pane_split = Some(PaneSplit {
                nonce: uuid::Uuid::new_v4(),
                created: Some("pane-a".into()),
            });
            state.selected_pane = Some("pane-a".into());
            state.input_ready = true;
            view.apply_browser_state(Some(state), cx);
        })
    });
    assert_eq!(marked(&view, cx), vec!["pane-a"]);
}

#[path = "layout_tests.rs"]
mod layout;

/// P3 (#929): over the picker, the window reports no text caret for the
/// shell it hides, so the system draws none at the pane's top left.
#[gpui::test]
fn the_picker_reports_no_caret_for_the_hidden_shell(cx: &mut TestAppContext) {
    use gpui::EntityInputHandler as _;
    let mut open = window(cx);
    let caret = |view: &Entity<SnapshotView>, cx: &mut VisualTestContext| {
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.bounds_for_range(0..0, Bounds::default(), window, cx)
            })
        })
    };
    assert!(
        caret(&open.view, open.cx).is_some(),
        "a terminal has its caret"
    );
    split_and_land(&mut open, "cmd-d");
    let Open { view, cx, .. } = open;
    assert_eq!(marked(&view, cx), vec!["pane-b"]);
    assert_eq!(caret(&view, cx), None);
}

#[path = "paste_tests.rs"]
mod paste;

/// A typed word matches a row only as the start of a word in its name
/// (#922 PM): a command that is part of a name ("rm" in "terminal", "at" in
/// "chat") runs; the start of a name picks its row.
#[test]
fn typed_words_match_a_row_only_at_a_word_start() {
    for command in ["rm", "w", "at", "ls", "top", "htop", "in"] {
        assert_eq!(
            picker::rows(command),
            vec![Row::Run(command.into()), Row::Terminal],
            "{command}"
        );
        assert_eq!(
            picker::on_return(command),
            Some(Choice::Run(command.into())),
            "{command}"
        );
    }
    for (typed, first) in [
        ("te", Row::Terminal),
        ("term", Row::Terminal),
        ("ch", Row::Chat),
        ("agent", Row::Chat),
        ("ag te", Row::AgentInTerminal),
    ] {
        assert_eq!(picker::rows(typed).first(), Some(&first), "{typed}");
    }
    assert_eq!(picker::on_return("te"), Some(Choice::Terminal));
}
