//! Keys typed after a split with the picker on (#922, review of #517): the
//! split's hold keeps them, exactly as with the picker off, and hands them
//! to the picker only once it binds to the new pane. Nothing reaches the old
//! pane, nothing is lost, and a Return or a paste typed early counts.
use super::*;
use gpui::ClipboardItem;

/// A publication from the worker, on the view's current request.
fn publish(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    edit: impl FnOnce(&mut browser::State),
) {
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let mut state = view.browser_state.clone();
            state.request = view.browser_request;
            edit(&mut state);
            view.apply_browser_state(Some(state), cx);
        })
    });
    draw(cx);
}

fn receipt() -> Option<PaneSplit> {
    Some(PaneSplit {
        nonce: uuid::Uuid::new_v4(),
        created: Some("pane-b".into()),
    })
}

/// The stream goes away for the re-issue, with the split's receipt.
fn reissuing(view: &Entity<SnapshotView>, cx: &mut VisualTestContext, with_receipt: bool) {
    publish(view, cx, |s| {
        s.input_ready = false;
        s.retained_preview = true;
        s.pane_actions = None;
        if with_receipt {
            s.pane_split = receipt();
        }
    });
}

/// The re-issued stream is up on pane-b. The catalog's state replaces the
/// worker's, so the receipt is gone from it.
fn reissued(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    publish(view, cx, |s| {
        s.pane_split = None;
        s.input_ready = true;
        s.retained_preview = false;
        s.selected_pane = Some("pane-b".into());
        s.pane_actions = Some(PaneActions {
            token: TOKEN.into(),
            id: "pane-b".into(),
            zoomed: false,
        });
    });
}

fn interrupted(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> bool {
    view.read_with(cx, |view, _| view.input_interrupted)
}

/// PK1: the receipt arrives while the stream is re-issued; keys typed then
/// wait in the hold and seed the picker.
#[gpui::test]
fn keys_typed_during_the_reissue_seed_the_picker(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    reissuing(&view, cx, true);
    // As `split_hold`'s cases type during the re-issue: text through the
    // input handler, a key through the key handler.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_text_in_range(None, "ls", window, cx)
        })
    });
    assert_eq!(inputs(&receiver), Vec::<String>::new(), "no pane gets them");
    reissued(&view, cx);
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("ls"));
    cx.simulate_keystrokes("x");
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("lsx"));
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert!(!interrupted(&view, cx), "no click needed");
}

/// PK2: the receipt arrives while the old pane's stream is still up; keys
/// typed then are held, never sent to the old pane.
#[gpui::test]
fn keys_typed_before_the_stream_goes_away_never_reach_the_old_pane(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    publish(&view, cx, |s| s.pane_split = receipt());
    cx.simulate_keystrokes("l s");
    assert_eq!(inputs(&receiver), Vec::<String>::new(), "not to pane-a");
    reissuing(&view, cx, false);
    reissued(&view, cx);
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("ls"));
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    assert!(!interrupted(&view, cx));
}

/// A composition during the hold stays local, and its commit goes whole to
/// the picker's text.
#[gpui::test]
fn a_composition_during_the_hold_goes_whole_to_the_picker(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    reissuing(&view, cx, true);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_and_mark_text_in_range(None, "かん", None, window, cx)
        })
    });
    reissued(&view, cx);
    view.read_with(cx, |view, _| {
        assert_eq!(view.marked, "かん", "still composing")
    });
    assert_eq!(
        inputs(&receiver),
        Vec::<String>::new(),
        "nothing half-delivered"
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_text_in_range(None, "漢", window, cx)
        })
    });
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("漢"));
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

/// The hold's deadline is the same with the picker on: within it the keys
/// seed the picker; past it they are dropped with the latch, and the
/// picker still shows.
#[gpui::test]
fn the_split_deadline_holds_with_the_picker_on(cx: &mut TestAppContext) {
    for (after, kept) in [(1500, true), (3500, false)] {
        let Open {
            view, receiver, cx, ..
        } = window(cx);
        cx.simulate_keystrokes("cmd-d");
        cx.simulate_keystrokes("h e l d");
        reissuing(&view, cx, true);
        view.update(cx, |view, _| {
            view.age_split_hold(std::time::Duration::from_millis(after))
        });
        reissued(&view, cx);
        let want = if kept { "held" } else { "" };
        assert_eq!(
            picker(&view, cx).map(|p| p.0).as_deref(),
            Some(want),
            "{after} ms"
        );
        assert_eq!(inputs(&receiver), Vec::<String>::new(), "{after} ms");
        assert_eq!(interrupted(&view, cx), !kept, "{after} ms");
    }
}

/// PK3: a Return typed before the picker shows is the picker's Return on the
/// text before it: the command runs in the new shell, at once.
#[gpui::test]
fn a_return_typed_early_runs_the_typed_command(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    cx.simulate_keystrokes("l s enter");
    reissuing(&view, cx, true);
    reissued(&view, cx);
    assert!(
        marked(&view, cx).is_empty(),
        "no picker: the choice is made"
    );
    let sent = inputs(&receiver);
    assert_eq!(
        sent,
        vec![
            r#"pane-b:Text("ls")"#.to_owned(),
            r#"pane-b:Key("Enter")"#.to_owned()
        ]
    );
}

/// Keys typed after an early Return go to the shell after the command; an
/// early Return on "chat" opens the agent step; an early Esc keeps the
/// shell, which gets the keys after it.
#[gpui::test]
fn keys_after_an_early_return_or_esc_go_where_it_chose(cx: &mut TestAppContext) {
    for (typed, picker_after, shell) in [
        ("l s enter p w d", None, "ls⏎pwd"),
        // A Backspace among the early keys edits the text, as in the picker.
        ("l s s backspace enter", None, "ls⏎"),
        ("c h a t enter", Some(Step::Agent), ""),
        ("l s escape p w d", None, "pwd"),
    ] {
        let Open {
            view, receiver, cx, ..
        } = window(cx);
        cx.simulate_keystrokes("cmd-d");
        cx.simulate_keystrokes(typed);
        reissuing(&view, cx, true);
        reissued(&view, cx);
        assert_eq!(picker(&view, cx).map(|p| p.1), picker_after, "{typed}");
        let sent: String = receiver
            .try_iter()
            .filter_map(|c| match c {
                browser::Command::Input { id, input, .. } if id == "pane-b" => match input {
                    keys::Input::Text(t) => Some(t),
                    keys::Input::Key(k) if k == "Enter" => Some("⏎".into()),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        assert_eq!(sent, shell, "{typed}");
    }
}

/// PK3: a paste typed before the picker shows is its text.
#[gpui::test]
fn a_paste_typed_early_is_the_pickers_text(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("make".into())));
    cx.simulate_keystrokes("cmd-d");
    cx.simulate_keystrokes("l s space cmd-v");
    reissuing(&view, cx, true);
    reissued(&view, cx);
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("ls make"));
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

/// PK4: in the open picker, a paste and committed IME text join its text,
/// without control characters; nothing reaches the shell below.
#[gpui::test]
fn a_paste_and_ime_text_go_into_the_open_picker(cx: &mut TestAppContext) {
    let mut open = window(cx);
    split_and_land(&mut open, "cmd-d");
    let Open {
        view, receiver, cx, ..
    } = open;
    receiver.try_iter().for_each(drop);
    cx.update(|_, cx| cx.write_to_clipboard(ClipboardItem::new_string("make\ttest\n".into())));
    cx.simulate_keystrokes("cmd-v");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_text_in_range(None, "漢字", window, cx)
        })
    });
    assert_eq!(
        picker(&view, cx).map(|p| p.0).as_deref(),
        Some("maketest漢字")
    );
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}

/// The picker waits for the hold: a publication on the new pane before the
/// stream was seen to go away proves nothing yet, so the keys stay held and
/// no picker shows until the re-issued stream binds them.
#[gpui::test]
fn the_picker_waits_until_the_hold_binds(cx: &mut TestAppContext) {
    let Open {
        view, receiver, cx, ..
    } = window(cx);
    cx.simulate_keystrokes("cmd-d");
    cx.simulate_keystrokes("l s");
    publish(&view, cx, |s| s.pane_split = receipt());
    reissued(&view, cx);
    assert!(marked(&view, cx).is_empty(), "not bound yet");
    assert_eq!(inputs(&receiver), Vec::<String>::new());
    reissuing(&view, cx, false);
    reissued(&view, cx);
    assert_eq!(picker(&view, cx).map(|p| p.0).as_deref(), Some("ls"));
    assert_eq!(inputs(&receiver), Vec::<String>::new());
}
