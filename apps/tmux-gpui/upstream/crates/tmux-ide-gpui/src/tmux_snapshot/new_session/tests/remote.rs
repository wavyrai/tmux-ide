use super::super::remote::words as remote_words;
use super::*;
use browser::remote_session::{Next, RemoteSession};

fn new(action: &str) -> Option<Next> {
    Some(Next::New {
        action: action.into(),
    })
}
fn remote(next: Option<Next>, notice: Option<&str>) -> Option<RemoteSession> {
    Some(RemoteSession {
        machine: "Build".into(),
        busy: false,
        notice: notice.map(str::to_owned),
        next,
    })
}
/// The requests for that machine: the offer, and whether it is the last one
/// once more.
fn sent(receiver: &mpsc::Receiver<browser::Command>) -> Vec<(String, bool)> {
    (receiver.try_iter())
        .filter_map(|command| match command {
            browser::Command::CreateRemoteSession {
                request: 0,
                action,
                again,
            } => Some((action, again)),
            _ => None,
        })
        .collect()
}
/// The button takes the offer of the machine it names, with nothing to fill
/// in first.
#[gpui::test]
fn the_button_starts_the_first_session_on_the_machine_it_names(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.remote_session = remote(new("one"), None);
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    draw(cx);
    // This Mac's button is another one, and is not made available by it.
    view.read_with(cx, |view, _| assert!(!view.local_session_available()));
    receiver.try_iter().for_each(drop);
    click(cx, "home-remote-session");
    assert_eq!(sent(&receiver), [("one".to_owned(), false)]);
    // Used up until the loop answers, and then not stuck.
    assert!(cx.debug_bounds("home-remote-session").is_none());
    view.update(cx, |view, cx| {
        view.browser_state.remote_session = remote(new("two"), Some("Couldn't."));
        view.refresh_new_session();
        cx.notify();
    });
    draw(cx);
    assert!(cx.debug_bounds("home-remote-session-notice").is_some());
    click(cx, "home-remote-session");
    assert_eq!(sent(&receiver), [("two".to_owned(), false)]);
}
/// "Try again" has the refresh icon, as the retry on Home's connection card
/// does; a new session has the plus.
#[gpui::test]
fn try_again_has_the_refresh_icon(cx: &mut TestAppContext) {
    use crate::tmux_snapshot::design::TextProbes;
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| make_view(window, cx, sender));
    cx.simulate_resize(size(px(1100.), px(800.)));
    let again = Some(Next::Again {
        action: "one".into(),
    });
    for (next, icon) in [(new("one"), "icons/plus.svg"), (again, "icons/refresh.svg")] {
        cx.update(|_, cx| cx.set_global(TextProbes::default()));
        view.update(cx, |view, cx| {
            view.browser_state.remote_session = remote(next, None);
            cx.notify();
        });
        draw(cx);
        let drawn = cx.update(|_, cx| cx.global::<TextProbes>().0.clone());
        let glyph = drawn.get("control-glyph-home-remote-session");
        assert_eq!(glyph.map(String::as_str), Some(icon));
    }
}
/// Two clicks are one request.
#[gpui::test]
fn try_again_sends_the_last_request_once(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (_, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        let again = Next::Again {
            action: "one".into(),
        };
        view.browser_state.remote_session = remote(Some(again), Some("The connection dropped."));
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    let button = cx.debug_bounds("home-remote-session").unwrap();
    cx.simulate_click(button.center(), Modifiers::default());
    cx.simulate_click(button.center(), Modifiers::default());
    assert_eq!(sent(&receiver), [("one".to_owned(), true)]);
}
/// Without a tmux server Home has no creation state either: the offer or the
/// notice alone brings the block.
#[gpui::test]
fn the_offer_and_the_notice_show_without_a_creation_state(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.create_session = None;
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    draw(cx);
    assert!(cx.debug_bounds("new-session-controls").is_none());
    for (state, button, notice) in [
        (remote(new("one"), None), true, false),
        (remote(None, Some("Couldn't.")), false, true),
        (remote(new("one"), Some("Couldn't.")), true, true),
    ] {
        view.update(cx, |view, cx| {
            view.browser_state.remote_session = state;
            cx.notify();
        });
        draw(cx);
        assert_eq!(cx.debug_bounds("home-remote-session").is_some(), button);
        assert_eq!(
            cx.debug_bounds("home-remote-session-notice").is_some(),
            notice
        );
    }
}
/// The loop takes the click within a double click: the sessions below still
/// stay out of the button's place while the machine is asked.
#[gpui::test]
fn no_session_moves_under_a_second_click(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        let again = Next::Again {
            action: "one".into(),
        };
        view.browser_state.remote_session = remote(Some(again), Some("The connection dropped."));
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    draw(cx);
    let button = cx.debug_bounds("home-remote-session").unwrap();
    let list = cx.debug_bounds("tmux-home-session-0").unwrap();
    click(cx, "home-remote-session");
    assert_eq!(cx.debug_bounds("new-session-creating"), Some(button));
    view.update(cx, |view, cx| {
        let mut asked = remote(None, Some("Creating a session on Build…")).unwrap();
        asked.busy = true;
        view.browser_state.remote_session = Some(asked);
        view.refresh_new_session();
        assert!(view.new_session_queued.is_none());
        cx.notify();
    });
    draw(cx);
    assert!(cx.debug_bounds("home-remote-session").is_none());
    let row = cx.debug_bounds("tmux-home-session-0").unwrap();
    assert!(row.top() >= button.bottom(), "{row:?} under {button:?}");
    assert_eq!(row, list);
    assert_eq!(cx.debug_bounds("new-session-creating"), Some(button));
    receiver.try_iter().for_each(drop);
    cx.simulate_click(button.center(), Modifiers::default());
    assert_eq!(receiver.try_iter().count(), 0);
}
#[test]
fn the_button_names_the_machine() {
    let action = String::new();
    let (label, says) = remote_words(
        &Next::New {
            action: action.clone(),
        },
        "Build",
    );
    assert_eq!(label, "New session on Build");
    assert_eq!(says, "Create a session on Build");
    assert!(
        remote_words(&Next::Again { action }, "Build")
            .1
            .ends_with("on Build")
    );
}
