//! "Use this machine" takes nothing once the window says something else than
//! the button that was clicked did.
#![allow(clippy::unwrap_used)]
use super::super::connection::Act;
use super::super::fit_test_support::fixture_view;
use super::{OtherMachine, Use, browser};
use std::sync::mpsc;

fn answered(environment: &str) -> OtherMachine {
    OtherMachine {
        machine: "spark".into(),
        label: "Spark".into(),
        environment: environment.into(),
    }
}
/// What a window that shows `state` for request 7 sends when a button drawn
/// for `request` is used: whether a machine is taken.
fn takes(cx: &mut gpui::TestAppContext, state: browser::State, request: u64, chosen: &Use) -> bool {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| fixture_view(window, cx, sender, 7, state));
    while receiver.try_recv().is_ok() {}
    view.update_in(cx, |view, window, cx| {
        view.use_machine(request, chosen, window, cx);
    });
    receiver.try_iter().any(|command| {
        matches!(
            command,
            browser::Command::UseMachine { .. } | browser::Command::FleetUseMachine { .. }
        )
    })
}
#[gpui::test]
fn an_old_home_card_takes_no_machine(cx: &mut gpui::TestAppContext) {
    let told = |other: Option<OtherMachine>| browser::State {
        request: 7,
        surface: browser::Surface::Home,
        home_phase: browser::HomePhase::Unavailable,
        act: Some(Act::SshIdentity),
        other_machine: other,
        ..Default::default()
    };
    let button = Use::Home(answered("another"));
    let same = Some(answered("another"));
    assert!(takes(cx, told(same.clone()), 7, &button));
    assert!(!takes(cx, told(same), 6, &button), "an old request");
    // Yet another machine answered since, or the right one is back.
    let third = Some(answered("third"));
    assert!(!takes(cx, told(third), 7, &button), "another answer");
    assert!(!takes(cx, told(None), 7, &button), "no question any more");
}
#[gpui::test]
fn an_old_row_takes_no_machine(cx: &mut gpui::TestAppContext) {
    let told = |accept: Option<&str>| {
        let mut fleet: browser::fleet::Fleet = serde_json::from_value(serde_json::json!({
            "groups": [{"id": "spark", "label": "Spark", "state": "disconnected",
                "conflict": false, "omittedSessions": 0, "sessions": [], "retry": "again",
                "diagnostic": {"phase": "needs-attention", "failure": "other-machine"}}],
            "omittedGroups": 0,
            "preferences": {"revision": 1, "phase": "ready", "error": null}
        }))
        .unwrap();
        fleet.groups[0].accept = accept.map(str::to_owned);
        browser::State {
            request: 7,
            surface: browser::Surface::Home,
            home_phase: browser::HomePhase::Live,
            fleet: Some(fleet),
            ..Default::default()
        }
    };
    let button = Use::Row("this-one".into());
    assert!(takes(cx, told(Some("this-one")), 7, &button));
    assert!(
        !takes(cx, told(Some("this-one")), 6, &button),
        "old request"
    );
    assert!(!takes(cx, told(Some("a-new-one")), 7, &button), "a new row");
    assert!(!takes(cx, told(None), 7, &button), "no question any more");
}
