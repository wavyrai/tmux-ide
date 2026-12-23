//! The first key of a burst is typed text like the rest: the window takes it
//! from the platform also when the key itself begins the hold, and while no
//! frame shows. Otherwise it is lost and what follows it is sent.
use super::*;

const KEYS: &str = "s y 1 2 enter x";
fn sent_keys(receiver: &mpsc::Receiver<browser::Command>) -> Vec<(String, String)> {
    (typed(receiver).into_iter())
        .map(|(pane, _, key)| (pane, key))
        .collect()
}
fn whole(pane: &str) -> Vec<(String, String)> {
    ["s", "y", "1", "2", "Enter", "x"]
        .map(|key| (pane.to_owned(), key.to_owned()))
        .into()
}
/// Input is given up for a moment; the window stays up.
fn unready(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    read(view, cx, |view| browser::State {
        input_ready: false,
        input_targets: vec![],
        native_focus_target: None,
        ..view.browser_state.clone()
    })
}
/// A window shown again waits for its panes' fresh state: what the terminal
/// loop publishes when some of it comes after input was granted.
fn revealing(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    browser::State {
        reveal_hold: true,
        status: "Updating the terminal layout…".into(),
        ..unready(view, cx)
    }
}

fn revealed(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) -> browser::State {
    browser::State {
        reveal_hold: false,
        ..up(view, cx, FAR)
    }
}
/// The window up on `FAR`, at its own size: nothing is held.
fn settled(cx: &mut TestAppContext) -> View<'_> {
    let (view, receiver, cx) = open(cx);
    choose(&view, cx, Selection::Pane(FAR.into()));
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert!(read(&view, cx, |view| view.pending_input.is_none()));
    receiver.try_iter().for_each(drop);
    (view, receiver, cx)
}

/// Home, 5 s, and back to a session of another machine whose stream is still
/// warm. Its last frame is up at once and takes input, so the open's hold
/// ends unused. Then its panes' fresh state comes, and input waits for it.
#[gpui::test]
fn the_first_key_after_a_quick_return_from_home_is_not_lost(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    on_home(&view, cx);
    choose(&view, cx, Selection::Session("session".into()));
    // The parked stream is resumed: its pane is known from the start.
    let state = browser::State {
        selected_pane: Some(FAR.into()),
        status: "Connecting terminal".into(),
        ..catalog(&view, cx)
    };
    publish(&view, cx, state);
    let state = up(&view, cx, FAR);
    publish(&view, cx, state);
    assert!(read(&view, cx, |view| view.pending_input.is_none()));
    let state = revealing(&view, cx);
    publish(&view, cx, state.clone());
    receiver.try_iter().for_each(drop);
    cx.simulate_keystrokes("s");
    // Another pane's fresh state draws the window again.
    publish(&view, cx, state);
    cx.simulate_keystrokes("y 1 2 enter x");
    assert_eq!(typed(&receiver), [], "sent before the pane takes input");
    let state = revealed(&view, cx);
    publish(&view, cx, state);
    assert_eq!(sent_keys(&receiver), whole(FAR));
    assert!(!read(&view, cx, |view| view.input_interrupted));
}

/// The same wait with no frame to show.
#[gpui::test]
fn keys_typed_while_a_window_shown_again_has_no_frame_all_arrive(cx: &mut TestAppContext) {
    let (view, receiver, cx) = settled(cx);
    let state = browser::State {
        frame: None,
        ..revealing(&view, cx)
    };
    publish(&view, cx, state);
    cx.simulate_keystrokes(KEYS);
    let state = revealed(&view, cx);
    publish(&view, cx, state);
    assert_eq!(sent_keys(&receiver), whole(FAR));
}

/// A dropped stream is being put back: its last frame is up, read-only, and
/// the first key begins the hold.
#[gpui::test]
fn text_typed_while_a_dropped_stream_comes_back_all_arrives(cx: &mut TestAppContext) {
    let (view, receiver, cx) = settled(cx);
    let live = read(&view, cx, |view| view.browser_state.clone());
    let state = browser::State {
        retained_preview: true,
        reconnect_attempt: Some(1),
        ..unready(&view, cx)
    };
    publish(&view, cx, state);
    cx.simulate_keystrokes(KEYS);
    assert_eq!(typed(&receiver), []);
    publish(&view, cx, live);
    // Held text is joined before it goes out.
    let sent: Vec<_> = (typed(&receiver).into_iter())
        .map(|(_, _, key)| key)
        .collect();
    assert_eq!(sent, ["sy12", "Enter", "x"]);
}

/// A split's stream is re-issued, with the old window up or with no frame.
#[gpui::test]
fn text_typed_after_a_split_all_arrives(cx: &mut TestAppContext) {
    for frame_kept in [true, false] {
        let (view, receiver, cx) = settled(cx);
        cx.update(|_, cx| view.update(cx, |view, _| view.hold_split_input()));
        assert!(read(&view, cx, |view| view.split_hold_waiting()));
        let mut state = browser::State {
            retained_preview: frame_kept,
            pane_split: Some(browser::PaneSplit {
                nonce: uuid::Uuid::new_v4(),
                created: Some(OTHER.into()),
            }),
            ..unready(&view, cx)
        };
        if !frame_kept {
            state.frame = None;
        }
        publish(&view, cx, state);
        cx.simulate_keystrokes(KEYS);
        assert_eq!(typed(&receiver), []);
        let state = up(&view, cx, OTHER);
        publish(&view, cx, state);
        assert_eq!(sent_keys(&receiver), whole(OTHER), "frame: {frame_kept}");
    }
}

/// No hold takes the keys: they are refused, the first one too, and none of
/// them is sent when input is back a moment later.
#[gpui::test]
fn keys_with_nothing_to_hold_them_are_refused_from_the_first(cx: &mut TestAppContext) {
    for framed in [true, false] {
        let (view, receiver, cx) = settled(cx);
        let mut state = unready(&view, cx);
        if !framed {
            state.frame = None;
        }
        publish(&view, cx, state);
        cx.simulate_keystrokes("s");
        assert!(read(&view, cx, |view| view.input_interrupted));
        let state = up(&view, cx, FAR);
        publish(&view, cx, state);
        cx.simulate_keystrokes("y enter");
        assert_eq!(typed(&receiver), [], "frame: {framed}");
    }
}

/// The window asked tmux for its size, and shows no frame until it has it.
#[gpui::test]
fn text_typed_while_a_resized_window_has_no_frame_all_arrives(cx: &mut TestAppContext) {
    let (view, receiver, cx) = open(cx);
    let live = read(&view, cx, |view| view.browser_state.clone());
    assert!(read(&view, cx, SnapshotView::pending_input_ready));
    let state = browser::State {
        frame: None,
        ..unready(&view, cx)
    };
    publish(&view, cx, state);
    cx.simulate_keystrokes(KEYS);
    assert_eq!(typed(&receiver), []);
    let state = browser::State {
        frame: Some(read(&view, cx, fitted)),
        ..live
    };
    publish(&view, cx, state);
    assert_eq!(sent_keys(&receiver), whole(OLD));
}
