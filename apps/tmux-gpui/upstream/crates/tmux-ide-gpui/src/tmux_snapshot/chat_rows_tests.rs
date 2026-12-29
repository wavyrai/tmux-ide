//! Card #896: a chat shows in Home and the sidebar like any agent. Its mark
//! wears the chat badge (a terminal agent keeps the bare mark), its title is
//! its name, a blocked chat says which permission it waits on, and a click
//! opens it by the agent's own paths. Each test renders the site and reads
//! what it drew.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_snapshot::{
    browser, browser_ui::sidebar, design::TextProbes, fit_test_support::fixture_view,
};
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};
use herdr_client::{
    tmux_daemon::{ChatHarness, ChatId},
    tmux_topology::ChatBadge,
};
use std::{collections::BTreeMap, sync::mpsc};

/// One roster row; `chat` is the chat's `statusText` (`Some(None)`: a chat
/// with none), `None` a terminal agent.
fn agent(
    key: &str,
    session: &str,
    name: &str,
    status: &str,
    chat: Option<Option<&str>>,
) -> serde_json::Value {
    let mut row = serde_json::json!({"key": key, "sessionId": session,
        "paneId": format!("pane-{key}"), "name": name, "sessionLabel": session,
        "harness": "claude-code", "status": status,
        "attention": status == "BLOCKED", "available": true});
    if let Some(text) = chat {
        row["chat"] = serde_json::json!({ "statusText": text });
    }
    row
}
fn roster(rows: Vec<serde_json::Value>) -> browser::home_agents::Roster {
    serde_json::from_value(
        serde_json::json!({"revision": 4, "phase": "live", "rows": rows,
        "observedSessions": 4, "totalSessions": 4, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null}),
    )
    .unwrap()
}
/// Home's agents: a blocked chat on alpha; a working chat and a finished
/// terminal agent on bravo; a finished chat and one whose agent exited on
/// charlie; a failed terminal agent on delta.
fn home_rows() -> Vec<serde_json::Value> {
    vec![
        agent(
            "chat-blocked",
            "session-a",
            "Retry policy for uploads",
            "BLOCKED",
            Some(Some("Run pnpm build")),
        ),
        agent(
            "chat-working",
            "session-b",
            "Fix flaky reconnect test",
            "WORKING",
            Some(None),
        ),
        agent("term-done", "session-b", "claude", "DONE", None),
        agent("chat-done", "session-c", "New chat", "DONE", Some(None)),
        agent(
            "chat-exited",
            "session-c",
            "Port nav rows",
            "FAILED",
            Some(Some("Agent exited")),
        ),
        agent("term-failed", "session-d", "codex", "FAILED", None),
    ]
}
fn fleet() -> browser::fleet::Fleet {
    let session = |id: &str, live: &str, n: u8| {
        serde_json::json!({"id": id, "name": id, "paneCount": 1, "sessionId": live,
            "selection": format!("70500000-0000-4000-8000-00000000000{n}")})
    };
    serde_json::from_value(serde_json::json!({"omittedGroups": 0, "groups": [{
        "id": "local", "label": "Local", "state": "ready", "conflict": false,
        "omittedSessions": 0, "sessions": [
            session("alpha", "session-a", 1), session("bravo", "session-b", 2),
            session("charlie", "session-c", 3), session("delta", "session-d", 4)]}]}))
    .unwrap()
}
fn home(rows: Vec<serde_json::Value>) -> browser::State {
    browser::State {
        surface: browser::Surface::Home,
        home_phase: browser::HomePhase::Live,
        request: 7,
        home_agents: Some(roster(rows)),
        fleet: Some(fleet()),
        ..Default::default()
    }
}

fn open(
    cx: &mut TestAppContext,
    state: browser::State,
) -> (
    Entity<SnapshotView>,
    &mut VisualTestContext,
    mpsc::Receiver<browser::Command>,
) {
    let (sender, receiver) = mpsc::sync_channel(64);
    cx.update(|cx| cx.set_global(TextProbes::default()));
    let (view, cx) = cx.add_window_view(|window, cx| {
        let mut view = fixture_view(window, cx, sender, 7, state);
        // Home has no pane on screen.
        view.frame = None;
        view.painted_frame = None;
        view.browser_state.frame = None;
        view.browser_state.selected_pane = None;
        view.browser_state.regions.clear();
        view
    });
    cx.simulate_resize(size(px(1400.), px(900.)));
    draw(cx);
    receiver.try_iter().for_each(drop);
    (view, cx, receiver)
}
fn draw(cx: &mut VisualTestContext) -> BTreeMap<String, String> {
    cx.update(|_, cx| cx.global_mut::<TextProbes>().0.clear());
    cx.update(|window, cx| window.draw(cx).clear(cx));
    cx.update(|_, cx| cx.global::<TextProbes>().0.clone())
}
fn says(probes: &BTreeMap<String, String>, key: &str) -> String {
    probes
        .get(key)
        .unwrap_or_else(|| panic!("{key} not painted: {probes:#?}"))
        .clone()
}
fn bounds(cx: &mut VisualTestContext, selector: String) -> Option<Bounds<Pixels>> {
    cx.debug_bounds(Box::leak(selector.into_boxed_str()))
}

/// A sidebar with room for a title and the words after it.
fn widen(view: &Entity<SnapshotView>, cx: &mut VisualTestContext) {
    view.update(cx, |view, cx| {
        view.sidebar_resize.set_width(470.);
        cx.notify();
    });
}

/// The badge sits over the mark's lower right corner.
fn at_the_corner(mark: Bounds<Pixels>, badge: Bounds<Pixels>) {
    assert!(badge.size.width > px(0.) && badge.size.width < mark.size.width);
    assert!(mark.contains(&badge.origin), "{mark:?} {badge:?}");
    assert!(badge.center().x > mark.center().x && badge.center().y > mark.center().y);
}

/// A blocked chat's chip: the badged mark, and "Needs input" with the
/// permission's title on the attention wash. A terminal agent's chip keeps
/// the bare mark.
#[gpui::test]
fn a_blocked_chats_chip_wears_the_badge_and_names_its_permission(cx: &mut TestAppContext) {
    let (_, cx, _) = open(cx, home(home_rows()));
    let probes = draw(cx);
    assert_eq!(
        says(&probes, "fleet-session-asks-0-0"),
        "· Needs input: Run pnpm build"
    );
    let chip = bounds(cx, "fleet-session-agent-0-0".into()).unwrap();
    let mark = bounds(cx, "fleet-session-chat-0-0".into()).unwrap();
    let badge = bounds(cx, "fleet-session-chat-badge-0-0".into()).unwrap();
    assert!(chip.contains(&badge.center()), "the badge is on the chip");
    at_the_corner(mark, badge);
    assert!(
        bounds(cx, "fleet-session-chat-0-1".into()).is_some(),
        "a working chat wears it too"
    );
    for terminal in ["0-1-1", "0-3"] {
        assert!(bounds(cx, format!("fleet-session-agent-{terminal}")).is_some());
        assert!(
            bounds(cx, format!("fleet-session-chat-{terminal}")).is_none(),
            "{terminal}: a terminal agent keeps the bare mark"
        );
    }
}

/// A blocked chat without a title for its permission says "Needs input"
/// alone, as a terminal agent does.
#[gpui::test]
fn a_blocked_chat_without_a_permission_title_says_needs_input(cx: &mut TestAppContext) {
    let mut rows = home_rows();
    rows[0]["chat"]["statusText"] = serde_json::Value::Null;
    let (_, cx, _) = open(cx, home(rows));
    assert_eq!(says(&draw(cx), "fleet-session-asks-0-0"), "· Needs input");
}

/// An away machine's blocked chat keeps today's last-known words, with the
/// permission's title.
#[gpui::test]
fn an_away_machines_blocked_chat_says_last_known(cx: &mut TestAppContext) {
    let mut state = home(home_rows());
    let long_ago = std::time::Instant::now() - std::time::Duration::from_secs(3600);
    state.fleet.as_mut().unwrap().groups[0].away =
        Some((long_ago, std::time::SystemTime::UNIX_EPOCH));
    let (_, cx, _) = open(cx, state);
    assert_eq!(
        says(&draw(cx), "fleet-session-asks-0-0"),
        "· Needs input: Run pnpm build · last known"
    );
}

/// The other states read as a terminal agent's do; a chat whose agent
/// exited says so instead of "Failed".
#[gpui::test]
fn a_chats_other_states_read_as_an_agents(cx: &mut TestAppContext) {
    let (_, cx, _) = open(cx, home(home_rows()));
    let probes = draw(cx);
    assert_eq!(says(&probes, "fleet-session-state-0-1"), "Working");
    assert_eq!(says(&probes, "fleet-session-state-0-1-1"), "· Done");
    assert_eq!(says(&probes, "fleet-session-state-0-2"), "· Done");
    assert_eq!(says(&probes, "fleet-session-state-0-2-1"), "· Agent exited");
    assert_eq!(says(&probes, "fleet-session-state-0-3"), "· Failed");
    assert!(bounds(cx, "fleet-session-asks-0-1".into()).is_none());
}

/// A chat its daemon reports but can't open reads "Unavailable", as an
/// agent does, whatever its words.
#[gpui::test]
fn an_unavailable_chat_says_unavailable(cx: &mut TestAppContext) {
    let mut rows = home_rows();
    rows[4]["available"] = false.into();
    let (_, cx, _) = open(cx, home(rows));
    assert_eq!(
        says(&draw(cx), "fleet-session-state-0-2-1"),
        "· Unavailable"
    );
}

/// A click on a chat's chip opens it by the agent's own command, with its
/// roster key, as a terminal agent's chip does.
#[gpui::test]
fn a_chats_chip_opens_the_chat_as_an_agents_chip_opens_its_agent(cx: &mut TestAppContext) {
    for (chip, key) in [("0-0", "chat-blocked"), ("0-3", "term-failed")] {
        let (_, cx, receiver) = open(cx, home(home_rows()));
        let at = bounds(cx, format!("fleet-session-agent-{chip}")).unwrap();
        cx.simulate_click(at.center(), Modifiers::default());
        let command = receiver.try_recv().unwrap();
        assert!(
            matches!(&command, browser::Command::OpenAgent { from_request: 7, roster_revision: 4, key: k, .. } if k == key),
            "{chip}: {}",
            serde_json::to_string(&command).unwrap()
        );
    }
}

/// Home's pill, its waiting filter and the sidebar's Home count include a
/// blocked chat.
#[gpui::test]
fn a_blocked_chat_counts_as_needing_input(cx: &mut TestAppContext) {
    // Only the chat waits.
    let rows: Vec<_> = home_rows().into_iter().take(3).collect();
    let state = home(rows);
    assert_eq!(sidebar::pane_row::waiting_agents(&state), 1);
    assert_eq!(
        crate::tmux_snapshot::home::filters::waiting_sessions(&state, true),
        Some(["session-a".to_owned()].into_iter().collect())
    );
    let (_, cx, _) = open(cx, state);
    let probes = draw(cx);
    assert_eq!(says(&probes, "home-agents-attention"), "1 needs input");
    let badges: Vec<_> = probes
        .iter()
        .filter(|(k, _)| k.starts_with("sidebar-badge-"))
        .map(|(_, v)| v.clone())
        .collect();
    assert_eq!(badges, ["1"], "the sidebar's Home row");
}

/// The words that say which agent a row is.
fn words(row: &sidebar::Row) -> Option<&str> {
    row.words.as_ref().map(|words| words.full.as_str())
}

/// The index of the sidebar row for `agent`'s key, as it is drawn.
fn row_of(rows: &[sidebar::Row], agent: &str) -> usize {
    rows.iter()
        .position(|r| r.agent.as_deref() == Some(agent))
        .unwrap_or_else(|| panic!("no row for {agent}"))
}

/// Home's sidebar: each project's agents under it, a chat with its title
/// and the words for it, a terminal agent named by itself bare (#1028).
#[gpui::test]
fn homes_sidebar_draws_a_chat_with_its_title_and_words(cx: &mut TestAppContext) {
    let state = home(home_rows());
    let rows = sidebar::rows(&state);
    let (chat, terminal) = (row_of(&rows, "chat-blocked"), row_of(&rows, "term-done"));
    assert_eq!(
        (words(&rows[chat]), words(&rows[terminal])),
        (Some("Claude chat"), None)
    );
    assert_eq!(rows[chat].label, "Retry policy for uploads");
    let (view, cx, _) = open(cx, state);
    let probes = draw(cx);
    // A title that needs the room takes it from the words (#1028).
    assert!(bounds(cx, format!("tmux-sidebar-words-{chat}")).is_none());
    let working = row_of(&rows, "chat-working");
    assert!(bounds(cx, format!("tmux-sidebar-words-{working}")).is_none());
    widen(&view, cx);
    assert_eq!(
        says(&draw(cx), &format!("sidebar-words-{working}")),
        "Claude chat"
    );
    assert!(bounds(cx, format!("tmux-sidebar-words-{terminal}")).is_none());
    assert_eq!(
        says(&probes, "spoken-Retry policy for uploads"),
        "Retry policy for uploads, Claude chat, Needs input"
    );
}

/// A workspace whose fleet lists bravo's agents, a chat and a terminal
/// agent, under bravo's row (the mockup's fixture, #746).
fn workspace_fleet() -> browser::State {
    const SCOPE: &str = "22222222-2222-4222-8222-222222222222";
    let mut fleet: serde_json::Value = serde_json::to_value(serde_json::json!({
        "omittedGroups": 0, "groups": [{"id": "local", "label": "Local", "state": "ready",
            "conflict": false, "omittedSessions": 0,
            "servers": [{"id": "default", "label": "default", "state": "online",
                "generation": SCOPE, "selection": "33333333-3333-4333-8333-333333333333"}],
            "sessions": []}]}))
    .unwrap();
    fleet["groups"][0]["sessions"] = serde_json::json!([
        {"id": "alpha", "name": "alpha", "sessionId": "session-a", "serverId": "default",
         "paneCount": 1, "selection": "44444444-4444-4444-8444-444444444441"},
        {"id": "bravo", "name": "bravo", "sessionId": "session-b", "serverId": "default",
         "paneCount": 1, "selection": "44444444-4444-4444-8444-444444444442"}]);
    let mut publication: crate::tmux_snapshot::workspace_fleet_agents::Publication =
        serde_json::from_value(serde_json::json!({
        "request": 7, "scope": 1, "revision": 1, "phase": "live", "selectedKey": null,
        "observedSessions": 2, "totalSessions": 2, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null,
        "rows": [
            agent("chat-working", "session-b", "Fix flaky reconnect test", "WORKING", Some(None)),
            agent("term-done", "session-b", "claude", "DONE", None),
        ]}))
        .unwrap();
    for key in ["chat-working", "term-done"] {
        publication.sessions.insert(
            key.into(),
            crate::tmux_snapshot::workspace_fleet_agents::SessionScope {
                machine: "local".into(),
                server: "default".into(),
                generation: SCOPE.into(),
                session: "session-b".into(),
            },
        );
    }
    browser::State {
        surface: browser::Surface::Workspace,
        request: 7,
        selected_session: Some("session-a".into()),
        fleet: Some(serde_json::from_value(fleet).unwrap()),
        workspace_fleet_agents: Some(publication),
        ..Default::default()
    }
}

/// A workspace's fleet agent rows: a chat with its title and the
/// words for it, a terminal agent named by itself bare (#1028).
#[gpui::test]
fn a_fleet_agent_row_says_it_is_a_chat(cx: &mut TestAppContext) {
    let state = workspace_fleet();
    let rows = sidebar::rows(&state);
    let (chat, terminal) = (row_of(&rows, "chat-working"), row_of(&rows, "term-done"));
    assert_eq!(
        (words(&rows[chat]), words(&rows[terminal])),
        (Some("Claude chat"), None)
    );
    assert_eq!(rows[chat].label, "Fix flaky reconnect test");
    assert!(matches!(
        rows[chat].target,
        Some(sidebar::Target::FleetAgent { .. })
    ));
    let (view, cx, _) = open(cx, state);
    widen(&view, cx);
    draw(cx);
    assert!(bounds(cx, format!("tmux-sidebar-words-{chat}")).is_some());
    assert!(bounds(cx, format!("tmux-sidebar-words-{terminal}")).is_none());
}

fn choice(id: &str, label: &str, source: Option<browser::NameSource>) -> browser::Choice {
    browser::Choice {
        id: id.into(),
        label: label.into(),
        pane_count: None,
        window_id: None,
        browser_icon: None,
        display_name_source: source,
        window_label: None,
        largest_window: None,
    }
}
/// The open session's panes: a blocked chat the daemon lists, a working
/// terminal agent, a chat pane the daemon has not listed yet, and a shell.
fn open_session() -> browser::State {
    let mut state = browser::State {
        surface: browser::Surface::Workspace,
        request: 7,
        input_ready: true,
        sessions: vec![choice("session-a", "Alpha", None)],
        panes: vec![
            choice(
                "pane-chat-blocked",
                "node",
                Some(browser::NameSource::Title),
            ),
            choice(
                "pane-term",
                "Fix the build",
                Some(browser::NameSource::Title),
            ),
            choice(
                "pane-chat-new",
                "quiet-harbor",
                Some(browser::NameSource::Generated),
            ),
            choice("pane-shell", "zsh", Some(browser::NameSource::Process)),
        ],
        selected_session: Some("session-a".into()),
        workspace_agents: Some(
            serde_json::from_value({
                let mut roster = serde_json::json!({"revision": 1, "phase": "live",
                    "rows": [
                        agent("chat-blocked", "session-a", "Retry policy for uploads",
                            "BLOCKED", Some(Some("Run pnpm build"))),
                        agent("term", "session-a", "claude", "WORKING", None),
                    ],
                    "observedSessions": 1, "totalSessions": 1, "truncatedSessions": 0,
                    "truncatedRows": 0, "note": null});
                roster["sessionId"] = "session-a".into();
                roster
            })
            .unwrap(),
        ),
        ..Default::default()
    };
    state.chat_panes.insert(
        "pane-chat-new".into(),
        ChatBadge {
            chat_id: ChatId::try_from("chat_window0001".to_owned()).unwrap(),
            harness: ChatHarness::ClaudeCode,
        },
    );
    state
}
fn pane_row_of(rows: &[sidebar::Row], pane: &str) -> usize {
    rows.iter()
        .position(|r| r.pane.as_deref() == Some(pane))
        .unwrap_or_else(|| panic!("no row for {pane}"))
}

/// The open session's pane rows: a chat pane (known by the window's chat
/// panes, or by its agent's chat) with the badged mark and the chat's title;
/// a terminal agent and a shell with their bare marks.
#[gpui::test]
fn the_open_sessions_chat_panes_show_their_titles_and_words(cx: &mut TestAppContext) {
    let state = open_session();
    let rows = sidebar::rows(&state);
    let at = |pane| pane_row_of(&rows, pane);
    let (listed, unlisted) = (at("pane-chat-blocked"), at("pane-chat-new"));
    let (terminal, shell) = (at("pane-term"), at("pane-shell"));
    assert_eq!(words(&rows[listed]), Some("Claude chat"));
    assert_eq!(words(&rows[unlisted]), None, "its name says both");
    assert_eq!(words(&rows[terminal]), Some("Claude"));
    assert_eq!(words(&rows[shell]), None);
    // The chat's title, though the placeholder pane has a title of its own.
    assert_eq!(rows[listed].label, "Retry policy for uploads");
    assert_eq!(rows[unlisted].label, "Chat · Claude Code");
    assert_eq!(rows[terminal].label, "Fix the build");
    let (view, cx, _) = open(cx, state);
    widen(&view, cx);
    let probes = draw(cx);
    assert_eq!(
        says(&probes, &format!("sidebar-words-{terminal}")),
        "Claude"
    );
    // Its state is an agent pane's: the pill while it waits.
    assert_eq!(says(&probes, "agent-state-Sidebar"), "Needs input");
    assert_eq!(
        says(&probes, "spoken-Retry policy for uploads"),
        "Retry policy for uploads, Claude chat, Needs input"
    );
}

/// A click on a chat pane's row selects that pane, as a terminal pane's
/// row does.
#[gpui::test]
fn a_chat_panes_row_selects_its_pane_as_a_terminal_panes_does(cx: &mut TestAppContext) {
    for pane in ["pane-chat-blocked", "pane-chat-new", "pane-term"] {
        let (_, cx, receiver) = open(cx, open_session());
        let at = bounds(cx, format!("tmux-sidebar-pane:{pane}")).unwrap();
        cx.simulate_click(at.center(), Modifiers::default());
        let command = receiver
            .try_recv()
            .unwrap_or_else(|e| panic!("{pane}: {e:?} {at:?}"));
        assert!(
            matches!(&command, browser::Command::Pane { id, .. } if id == pane),
            "{pane}: {}",
            serde_json::to_string(&command).unwrap()
        );
    }
}

/// A click on a chat's row in Home's sidebar opens it by the agent's own
/// command.
#[gpui::test]
fn a_chats_row_in_homes_sidebar_opens_it_as_an_agent(cx: &mut TestAppContext) {
    for key in ["chat-blocked", "term-done"] {
        let state = home(home_rows());
        let row = row_of(&sidebar::rows(&state), key);
        let (_, cx, receiver) = open(cx, state);
        let at = bounds(cx, format!("tmux-sidebar-row-{row}")).unwrap();
        cx.simulate_click(at.center(), Modifiers::default());
        let command = receiver.try_recv().unwrap();
        assert!(
            matches!(&command, browser::Command::OpenAgent { key: k, .. } if k == key),
            "{key}"
        );
    }
}

#[path = "chat_rows_render_tests.rs"]
mod render;
