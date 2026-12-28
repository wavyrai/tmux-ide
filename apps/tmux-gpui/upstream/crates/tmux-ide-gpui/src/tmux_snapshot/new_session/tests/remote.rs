use super::super::remote::{title as remote_title, words as remote_words};
use super::*;
use browser::remote_session::{Next, RemoteSession};
use gpui::{Modifiers, VisualTestContext, px, size};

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
fn draw(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.draw(cx).clear(cx));
}
fn click(cx: &mut VisualTestContext, name: &'static str) {
    let button = cx.debug_bounds(name).unwrap();
    cx.simulate_click(button.center(), Modifiers::default());
    draw(cx);
}

/// The button opens a form for that machine, and the form sends its offer.
#[gpui::test]
fn the_form_sends_the_first_session_to_the_machine_it_names(cx: &mut TestAppContext) {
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
    click(cx, "home-remote-session");
    view.read_with(cx, |view, _| {
        assert_eq!(view.remote_machine(), Some("Build"));
        let dialog = view.new_session.as_ref().unwrap();
        assert!(matches!(&dialog.local_target, Target::Remote(action) if action == "one"));
    });
    receiver.try_iter().for_each(drop);
    cx.simulate_input("first");
    cx.simulate_keystrokes("enter");
    let sent: Vec<_> = receiver.try_iter().collect();
    assert!(
        matches!(&sent[..], [browser::Command::CreateRemoteSession { request: 0, action, name: Some(name) }] if action == "one" && name == "first"),
    );
    // Used up until the loop answers, and then not stuck.
    draw(cx);
    assert!(cx.debug_bounds("home-remote-session").is_none());
    view.update(cx, |view, cx| {
        view.browser_state.remote_session = remote(new("two"), Some("Couldn't."));
        view.refresh_new_session(cx);
        cx.notify();
    });
    draw(cx);
    assert!(cx.debug_bounds("home-remote-session-notice").is_some());
    click(cx, "home-remote-session");
    view.read_with(cx, |view, _| assert!(view.new_session.is_some()));
}
/// The offer ended while the name was typed: nothing is sent.
#[gpui::test]
fn the_form_closes_with_its_offer(cx: &mut TestAppContext) {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        view.browser_state.remote_session = remote(new("one"), None);
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    draw(cx);
    for ended in [None, remote(None, Some("Gone.")), remote(new("two"), None)] {
        view.update(cx, |view, cx| {
            view.browser_state.remote_session = remote(new("one"), None);
            cx.notify();
        });
        draw(cx);
        click(cx, "home-remote-session");
        receiver.try_iter().for_each(drop);
        view.update(cx, |view, _| view.browser_state.remote_session = ended);
        cx.simulate_input("first");
        cx.simulate_keystrokes("enter");
        let sent = receiver
            .try_iter()
            .any(|c| matches!(c, browser::Command::CreateRemoteSession { .. }));
        assert!(!sent);
        draw(cx);
        view.read_with(cx, |view, _| assert!(view.new_session.is_none()));
    }
}
/// "Try again" asks for no name, and one click is one request.
#[gpui::test]
fn try_again_sends_the_last_request_once(cx: &mut TestAppContext) {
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
    receiver.try_iter().for_each(drop);
    let button = cx.debug_bounds("home-remote-session").unwrap();
    cx.simulate_click(button.center(), Modifiers::default());
    cx.simulate_click(button.center(), Modifiers::default());
    view.read_with(cx, |view, _| assert!(view.new_session.is_none()));
    let sent: Vec<_> = receiver.try_iter().collect();
    assert!(
        matches!(&sent[..], [browser::Command::CreateRemoteSession { request: 0, action, name: None }] if action == "one"),
    );
}
#[test]
fn the_button_and_the_form_name_the_machine() {
    let action = String::new();
    let (label, says) = remote_words(
        &Next::New {
            action: action.clone(),
        },
        "Build",
    );
    assert_eq!(label, "New session on Build…");
    assert_eq!(says, "Create a session on Build");
    assert!(
        remote_words(&Next::Again { action }, "Build")
            .1
            .ends_with("on Build")
    );
    assert_eq!(remote_title("Build"), "First session on Build");
}
