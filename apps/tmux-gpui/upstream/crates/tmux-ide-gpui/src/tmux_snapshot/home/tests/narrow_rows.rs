//! What a session row keeps when Home is narrow (#1028): the agent that
//! needs you, its state, and that a session is too large to open here.
use super::*;
use crate::tmux_snapshot::design::TextProbes;

/// One session with these agents, `(name, status)`, and as many panes.
fn home<'a>(
    cx: &'a mut TestAppContext,
    agents: &[(&str, &str)],
    panes: (u64, Option<u64>),
) -> (Entity<SnapshotView>, &'a mut VisualTestContext) {
    let rows: Vec<_> = agents
        .iter()
        .map(|(name, status)| {
            serde_json::json!({"key": name, "sessionId": "$0", "paneId": name, "name": name,
                "sessionLabel": "x", "harness": "codex", "status": status,
                "attention": *status == "BLOCKED", "available": true})
        })
        .collect();
    let roster = serde_json::from_value(serde_json::json!({
        "revision": 1, "phase": "live", "observedSessions": 1, "totalSessions": 1,
        "truncatedSessions": 0, "truncatedRows": 0, "note": null, "rows": rows}))
    .unwrap();
    cx.update(|cx| cx.set_global(TextProbes::default()));
    let (sender, receiver) = mpsc::sync_channel(64);
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = make_view(window, cx, sender);
        let mut fleet: browser::fleet::Fleet = serde_json::from_slice(include_bytes!(
            "../../../../../../../fixtures/home-fleet.json"
        ))
        .unwrap();
        let session = &mut fleet.groups[0].sessions[0];
        (session.pane_count, session.largest_window) = panes;
        view.browser_state.fleet = Some(fleet);
        view.browser_state.home_agents = Some(roster);
        view
    });
    // The commands' channel stays open: a closed one disables the rows.
    std::mem::forget(receiver);
    (view, cx)
}

/// Draws at a window and sidebar width, as with VoiceOver on, and returns
/// the accessibility tree and the words drawn.
fn draw(
    view: &Entity<SnapshotView>,
    cx: &mut VisualTestContext,
    (width, sidebar): (f32, f32),
) -> (String, std::collections::BTreeMap<String, String>) {
    view.update(cx, |view, _| view.sidebar_resize.set_width(sidebar));
    cx.simulate_resize(size(px(width), px(900.)));
    cx.update(|window, cx| {
        cx.global_mut::<TextProbes>().0.clear();
        window.set_a11y_active_for_test(true);
        window.draw(cx).clear(cx);
        (
            window.debug_a11y_tree_json().unwrap(),
            cx.global::<TextProbes>().0.clone(),
        )
    })
}

/// A wide window; then the least window, where Home hides the sidebar, and
/// three with a sidebar, the last leaving Home the least it may.
const WIDE: (f32, f32) = (1400., 275.);
const NARROW: [(f32, f32); 4] = [(640., 275.), (900., 275.), (900., 420.), (900., 520.)];

/// The one chip there is room for is the most urgent agent's, wherever the
/// roster lists it, and "+N" names the others.
#[gpui::test]
fn the_most_urgent_agent_keeps_its_chip(cx: &mut TestAppContext) {
    let agents = [
        ("Ada", "IDLE"),
        ("Bo", "DONE"),
        ("Cy", "WORKING"),
        ("Di", "BLOCKED"),
    ];
    let (view, cx) = home(cx, &agents, (4, None));
    for at in NARROW {
        let (tree, words) = draw(&view, cx, at);
        assert_eq!(words["fleet-session-asks-0-0"], "· Needs input", "{at:?}");
        assert!(cx.debug_bounds("fleet-session-agent-0-0-1").is_none());
        assert!(
            tree.contains("3 more agents: Cy, Working; Bo, Done; Ada, Idle"),
            "{at:?}: {tree}"
        );
        // Neither the state nor "+N" is cut.
        let column = cx.debug_bounds("fleet-session-agents-0-0").unwrap();
        let row = cx.debug_bounds("fleet-session-0-0").unwrap();
        let chip = cx.debug_bounds("fleet-session-agent-0-0").unwrap();
        let state = cx.debug_bounds("fleet-session-asks-0-0").unwrap();
        let more = cx.debug_bounds("fleet-session-more-0-0").unwrap();
        assert!(state.right() <= chip.right(), "{at:?}: {state:?} {chip:?}");
        assert!(more.right() <= column.right(), "{at:?}: {more:?}");
        assert!(column.right() <= row.right(), "{at:?}: {column:?} {row:?}");
    }
    let (tree, words) = draw(&view, cx, WIDE);
    assert_eq!(words["fleet-session-asks-0-0"], "· Needs input");
    assert_eq!(words["fleet-session-state-0-0-1"], "Working");
    assert!(
        tree.contains("2 more agents: Bo, Done; Ada, Idle"),
        "{tree}"
    );
}

/// A waiting chat's permission gives way; "Needs input" doesn't.
#[gpui::test]
fn a_permission_shortens_before_needs_input(cx: &mut TestAppContext) {
    const PERMISSION: &str = "Run pnpm build and then every test in the workspace";
    let (view, cx) = home(cx, &[("Retry policy for uploads", "BLOCKED")], (1, None));
    view.update(cx, |view, _| {
        let roster = view.browser_state.home_agents.as_mut().unwrap();
        roster.rows[0].chat =
            Some(serde_json::from_value(serde_json::json!({"statusText": PERMISSION})).unwrap());
    });
    for at in NARROW.into_iter().chain([WIDE]) {
        let (tree, _) = draw(&view, cx, at);
        let chip = cx.debug_bounds("fleet-session-agent-0-0").unwrap();
        let state = cx.debug_bounds("fleet-session-asks-0-0").unwrap();
        assert!(state.right() <= chip.right(), "{at:?}: {state:?} {chip:?}");
        // VoiceOver has all of it.
        let said = format!("Retry policy for uploads, Needs input: {PERMISSION}");
        assert!(tree.contains(&said), "{at:?}: {tree}");
    }
}

/// Beside a chat with a long permission, the next agent's chip loses nothing.
#[gpui::test]
fn a_permission_shortens_before_the_next_agents_chip(cx: &mut TestAppContext) {
    let agents = [("Upload retries", "BLOCKED"), ("Port rows", "WORKING")];
    let (view, cx) = home(cx, &agents, (2, None));
    draw(&view, cx, WIDE);
    let alone = cx.debug_bounds("fleet-session-agent-0-0-1").unwrap();
    view.update(cx, |view, cx| {
        cx.notify();
        let roster = view.browser_state.home_agents.as_mut().unwrap();
        roster.rows[0].chat = Some(
            serde_json::from_value(serde_json::json!({
                "statusText": "Run pnpm build and then every test"}))
            .unwrap(),
        );
    });
    draw(&view, cx, WIDE);
    let column = cx.debug_bounds("fleet-session-agents-0-0").unwrap();
    let chip = cx.debug_bounds("fleet-session-agent-0-0").unwrap();
    let state = cx.debug_bounds("fleet-session-asks-0-0").unwrap();
    let next = cx.debug_bounds("fleet-session-agent-0-0-1").unwrap();
    assert!(state.right() <= chip.right(), "{state:?} {chip:?}");
    assert!(next.size.width >= alone.size.width, "{next:?} {alone:?}");
    assert!(next.right() <= column.right(), "{next:?} {column:?}");
}

/// A cut name is followed as closely as a whole one: by the gap between a
/// chip's parts, at every width.
#[gpui::test]
fn a_cut_name_leaves_no_wider_gap(cx: &mut TestAppContext) {
    let agents = [
        ("Rate limiting for the upload route", "BLOCKED"),
        ("Port the session rows", "WORKING"),
    ];
    let (view, cx) = home(cx, &agents, (2, None));
    let mut names = std::collections::BTreeSet::new();
    for width in (900..=1400).step_by(20) {
        draw(&view, cx, (width as f32, 275.));
        let chip = cx.debug_bounds("fleet-session-agent-0-0").unwrap();
        let state = cx.debug_bounds("fleet-session-asks-0-0").unwrap();
        let name = cx.debug_bounds("fleet-session-chip-name-0-0").unwrap();
        assert_eq!(state.left() - name.right(), px(4.), "{width}");
        // The chip ends with its state: 8 and the border.
        assert_eq!(chip.right() - state.right(), px(9.), "{width}");
        names.insert(f32::from(name.size.width) as u32);
    }
    assert!(names.len() > 2, "the name is cut at some widths: {names:?}");
}

/// A session too large to open here wears one mark at every width, and the
/// mark says why (#1028).
#[gpui::test]
fn a_too_large_session_wears_one_mark_at_every_width(cx: &mut TestAppContext) {
    let (view, cx) = home(cx, &[("Codex", "WORKING")], (38, None));
    const MARK: &str = "fleet-session-too-large-0-0";
    for (panes, why) in [
        (
            (38, None),
            "This session has 38 panes. This app opens sessions with up to 24.",
        ),
        (
            (60, Some(25)),
            "The largest window has 25 panes. This app opens windows with up to 24.",
        ),
    ] {
        view.update(cx, |view, cx| {
            cx.notify();
            let fleet = view.browser_state.fleet.as_mut().unwrap();
            let session = &mut fleet.groups[0].sessions[0];
            (session.pane_count, session.largest_window) = panes;
        });
        for at in NARROW.into_iter().chain([WIDE]) {
            let (tree, _) = draw(&view, cx, at);
            let mark = cx.debug_bounds(MARK).unwrap();
            let name = cx.debug_bounds("fleet-session-name-0-0").unwrap();
            assert!(mark.right() <= name.right(), "{at:?}: {mark:?} {name:?}");
            assert_eq!(mark.size, size(px(16.), px(16.)), "{at:?}");
            assert!(tree.contains(why), "{at:?}: {tree}");
            assert!(!tree.contains("too many"), "{at:?}: {tree}");
        }
    }
}

/// A session that opens has no mark.
#[gpui::test]
fn a_session_that_opens_has_no_mark(cx: &mut TestAppContext) {
    let (view, cx) = home(cx, &[], (60, Some(24)));
    for at in NARROW.into_iter().chain([WIDE]) {
        draw(&view, cx, at);
        assert!(cx.debug_bounds("fleet-session-0-0").is_some());
        assert!(cx.debug_bounds("fleet-session-too-large-0-0").is_none());
    }
}
