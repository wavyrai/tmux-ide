//! The first session on a Mac without a tmux server, from what the terminal
//! loop publishes to what is drawn and clicked. The state is the loop's own:
//! a test that writes it by hand hid that the button was never available.
use super::*;
use crate::tmux_snapshot::{SnapshotView, fit_test_support::fixture_view, welcome};
use core::prelude::v1::test;
use gpui::{Entity, Modifiers, TestAppContext, VisualTestContext, px, size};

struct Shown<'a> {
    view: Entity<SnapshotView>,
    cx: &'a mut VisualTestContext,
    clicks: mpsc::Receiver<Command>,
    bridge: Bridge,
}
impl Shown<'_> {
    /// Passes on what was published and what the view sent, and draws.
    /// Returns the first sessions the view asked for: the action and the name.
    fn turn(&mut self) -> Vec<(String, String)> {
        let state = self.bridge.mailbox.lock().unwrap().take();
        if let Some(state) = state {
            self.view
                .update(self.cx, |view, cx| view.apply_browser_state(state, cx));
        }
        self.cx.update(|window, cx| window.draw(cx).clear(cx));
        let mut created = Vec::new();
        for command in self.clicks.try_iter() {
            if let Command::CreateLocalSession {
                request: 0,
                action,
                name,
            } = &command
            {
                created.push((action.clone(), name.clone()));
            }
            self.bridge.commands.send(command).unwrap();
        }
        created
    }
    #[track_caller]
    fn until(&mut self, what: &str, wanted: impl Fn(&SnapshotView) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !self.view.read_with(self.cx, |view, _| wanted(view)) {
            assert!(Instant::now() < deadline, "never {what}");
            self.turn();
            std::thread::sleep(Duration::from_millis(5));
        }
        self.turn();
    }
    fn available(&self) -> bool {
        self.view
            .read_with(self.cx, |view, _| view.local_session_available())
    }
    fn click(&mut self, name: &'static str) {
        let button = self.cx.debug_bounds(name).unwrap();
        self.cx
            .simulate_click(button.center(), Modifiers::default());
    }
}
fn shown<'a>(daemon: &Daemon, cx: &'a mut TestAppContext) -> (Shown<'a>, NativeOwner) {
    let (bridge, owner) = start(daemon.record(), Default::default()).unwrap();
    let (sender, clicks) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = fixture_view(window, cx, sender, 0, State::default());
        (view.frame, view.painted_frame) = (None, None);
        view.browser_state = State {
            home_phase: HomePhase::Loading,
            ..State::default()
        };
        view
    });
    cx.simulate_resize(size(px(1100.), px(800.)));
    let shown = Shown {
        view,
        cx,
        clicks,
        bridge,
    };
    (shown, owner)
}
fn offered(view: &SnapshotView) -> bool {
    view.browser_state.local_session_create.is_some()
}

/// Every way in creates the first session with the action that was offered:
/// Home's button, the sidebar's + and the welcome's button.
#[gpui::test]
fn every_way_in_creates_the_first_session_with_the_offered_action(cx: &mut TestAppContext) {
    for way in [
        "home-new-local-session",
        "application-new-session",
        "welcome",
    ] {
        let daemon = Daemon::start();
        let (mut shown, owner) = shown(&daemon, cx);
        shown.until("offered", offered);
        assert!(shown.available(), "{way} is not available");
        assert!(
            shown.cx.debug_bounds("home-local-guidance").is_none(),
            "Home says to start tmux in Terminal"
        );
        assert!(
            shown.cx.debug_bounds("home-new-session").is_none(),
            "a second button names a server that is not there"
        );
        let action = shown.view.read_with(shown.cx, |view, _| {
            let offer = view.browser_state.local_session_create.clone();
            offer.unwrap().action
        });
        if way == "welcome" {
            let view = shown.view.clone();
            shown.cx.update(|window, cx| {
                view.update(cx, |view, cx| {
                    view.welcome.open = true;
                    view.welcome_act(welcome::Act::StartNew, window, cx);
                })
            });
        } else {
            shown.click(way);
        }
        shown.turn();
        shown.cx.simulate_input("first");
        // The loop publishes again while the name is typed: the form stays.
        shown
            .bridge
            .commands
            .send(Command::Presence {
                active: true,
                revision: 1,
            })
            .unwrap();
        shown.turn();
        shown.cx.simulate_keystrokes("enter");
        assert_eq!(shown.turn(), [(action, "first".to_owned())], "{way}");
        // This daemon refuses it. Nothing else can be created meanwhile, nor
        // after, until the list is read again.
        assert!(!shown.available());
        shown.until("refused", |view| {
            view.browser_state.home_phase == HomePhase::Unavailable
        });
        assert_eq!(daemon.writes.load(Ordering::SeqCst), 1, "{way}");
        assert!(!shown.available());
        // It is over: Home does not go on saying that it creates a session.
        assert!(
            shown
                .view
                .read_with(shown.cx, |v, _| v.new_session_queued.is_none())
        );
        for name in ["home-new-local-session", "application-new-session"] {
            shown.click(name);
            shown.turn();
            assert!(
                shown
                    .view
                    .read_with(shown.cx, |v, _| v.new_session.is_none())
            );
        }
        assert_eq!(daemon.writes.load(Ordering::SeqCst), 1, "{way}");
        owner.shutdown().unwrap();
    }
}
/// While the loop asks whether a first session may be created, and in the
/// background, Home does not send the person to Terminal: the button comes.
#[gpui::test]
fn home_never_says_terminal_while_the_offer_is_on_its_way(cx: &mut TestAppContext) {
    let daemon = Daemon::start();
    let (mut shown, owner) = shown(&daemon, cx);
    let deadline = Instant::now() + Duration::from_secs(20);
    for (active, revision) in [(true, 2), (false, 3), (true, 4)] {
        let focus = Command::Presence { active, revision };
        shown.bridge.commands.send(focus).unwrap();
        loop {
            shown.turn();
            assert!(
                shown.cx.debug_bounds("home-local-guidance").is_none(),
                "Home says to start tmux in Terminal"
            );
            let done = shown.view.read_with(shown.cx, |view, _| {
                let state = &view.browser_state;
                state.presence_revision == revision
                    && state.home_phase == HomePhase::Live
                    && offered(view) == active
            });
            if done {
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    owner.shutdown().unwrap();
}
/// The first load, before anything is known of this Mac: no advice yet.
/// A list without this Mac's service gets it.
#[gpui::test]
fn home_says_terminal_only_after_it_loaded(cx: &mut TestAppContext) {
    let daemon = Daemon::start();
    let (shown, owner) = shown(&daemon, cx);
    for (home_phase, said) in [(HomePhase::Loading, false), (HomePhase::Live, true)] {
        let state = State {
            home_phase,
            ..State::default()
        };
        shown.view.update(shown.cx, |view, cx| {
            view.apply_browser_state(Some(state), cx)
        });
        shown.cx.update(|window, cx| window.draw(cx).clear(cx));
        let guidance = shown.cx.debug_bounds("home-local-guidance");
        assert_eq!(guidance.is_some(), said, "{home_phase:?}");
    }
    owner.shutdown().unwrap();
}
/// With another machine selected nothing is offered on this Mac, so Home
/// says how to start tmux here, whether or not this Mac's service answers.
#[gpui::test]
fn home_says_terminal_while_another_machine_is_selected(cx: &mut TestAppContext) {
    let daemon = Daemon::start();
    let (shown, owner) = shown(&daemon, cx);
    let group = |id: &str, state: &str| {
        serde_json::json!({"id": id, "label": id, "state": state, "conflict": false,
            "sessions": [], "omittedSessions": 0, "servers": []})
    };
    // The selected machine's group comes first.
    for (groups, said) in [
        ([group("remote", "ready"), group("local", "ready")], true),
        (
            [group("remote", "ready"), group("local", "connecting")],
            true,
        ),
        ([group("local", "ready"), group("remote", "ready")], false),
    ] {
        let fleet = serde_json::json!({"groups": groups, "omittedGroups": 0});
        let state = State {
            home_phase: HomePhase::Live,
            fleet: Some(serde_json::from_value(fleet).unwrap()),
            ..State::default()
        };
        shown.view.update(shown.cx, |view, cx| {
            view.apply_browser_state(Some(state), cx)
        });
        shown.cx.update(|window, cx| window.draw(cx).clear(cx));
        let guidance = shown.cx.debug_bounds("home-local-guidance");
        assert_eq!(guidance.is_some(), said, "{groups:?}");
    }
    owner.shutdown().unwrap();
}
/// After the form was sent, New session is available again once the loop
/// says how it went: the first session is open, or another offer came.
#[gpui::test]
fn the_button_is_back_after_the_first_session(cx: &mut TestAppContext) {
    let daemon = Daemon::start();
    let (mut shown, owner) = shown(&daemon, cx);
    shown.until("offered", offered);
    let state = shown
        .view
        .read_with(shown.cx, |view, _| view.browser_state.clone());
    let submit = |shown: &mut Shown| {
        shown.click("home-new-local-session");
        // This test plays the loop from here. What the real one still
        // publishes has the first offer, which would close the second form.
        shown.cx.update(|window, cx| window.draw(cx).clear(cx));
        shown.cx.simulate_input("first");
        shown.cx.simulate_keystrokes("enter");
        assert_eq!(shown.clicks.try_iter().count(), 1);
        assert!(!shown.available());
    };
    let apply = |shown: &mut Shown, state: &State| {
        let state = Some(state.clone());
        shown
            .view
            .update(shown.cx, |view, cx| view.apply_browser_state(state, cx));
        shown.cx.update(|window, cx| window.draw(cx).clear(cx));
    };
    let says = |shown: &mut Shown| shown.cx.debug_bounds("new-session-controls").is_some();
    assert!(!says(&mut shown), "nothing to say yet");
    submit(&mut shown);
    // The same publication again, and the creation under way, settle nothing.
    apply(&mut shown, &state);
    assert!(!shown.available());
    let mut creating = state.clone();
    creating.local_session_create = None;
    creating.home_phase = HomePhase::Loading;
    apply(&mut shown, &creating);
    assert!(
        shown
            .view
            .read_with(shown.cx, |v, _| v.new_session_queued.is_some())
    );
    assert!(says(&mut shown), "Home says it creates the session");
    // A new offer: the button works again.
    let mut again = state.clone();
    again.local_session_create.as_mut().unwrap().action = uuid::Uuid::new_v4().to_string();
    apply(&mut shown, &again);
    assert!(shown.available());
    submit(&mut shown);
    // The session opened, at the same request.
    let mut opened = creating.clone();
    opened.surface = Surface::Workspace;
    apply(&mut shown, &opened);
    assert!(
        shown
            .view
            .read_with(shown.cx, |v, _| v.new_session_queued.is_none())
    );
    // A creation that failed or runs blocks, whatever is offered.
    for phase in [CreatePhase::Pending, CreatePhase::Failed] {
        let mut blocked = state.clone();
        blocked.create_session = Some(CreateSession {
            phase,
            error: None,
            revision: 1,
        });
        apply(&mut shown, &blocked);
        assert!(!shown.available());
    }
    owner.shutdown().unwrap();
}
