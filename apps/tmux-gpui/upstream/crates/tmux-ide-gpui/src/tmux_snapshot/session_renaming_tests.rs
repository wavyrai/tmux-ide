#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_snapshot::fit_test_support::fixture_view;
use core::prelude::v1::test;
use gpui::TestAppContext;
use std::sync::mpsc;

/// The home folder took the place of one that is gone: the window says so
/// once, also in the session that opened, and the next click ends it.
#[gpui::test]
fn a_notice_about_a_new_session_shows_once(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        fixture_view(window, cx, sender, 3, browser::State::default())
    });
    let says = |view: &mut SnapshotView, request, cx: &mut Context<SnapshotView>| {
        view.browser_state.request = 3;
        view.browser_state.session_notice = Some(browser::SessionNotice {
            request,
            text: "The session is in the home folder.".into(),
        });
        view.refresh_renaming(cx);
        view.said_of_session().is_some()
    };
    view.update(cx, |view, cx| {
        assert_eq!(view.browser_request, 3);
        assert!(!says(view, 2, cx), "an older session's");
        assert!(says(view, 3, cx));
        view.end_session_notice();
        assert!(!says(view, 3, cx), "it came back");
    });
}
/// Without a terminal loop there will be no answer.
#[gpui::test]
fn a_name_without_a_loop_is_not_waited_for(cx: &mut TestAppContext) {
    let (sender, _receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        fixture_view(window, cx, sender, 0, browser::State::default())
    });
    view.update(cx, |view, cx| {
        view.name_sent("fleet-a".into(), "release".into());
        view.refresh_renaming(cx);
        assert!(view.renaming_any());
        view.browser_commands = None;
        view.refresh_renaming(cx);
        assert!(!view.renaming_any());
    });
}
