//! `<theme>+mock` (#746): the session window as the approved mockup draws it.
//! The open project lists its panes (a Claude pane at work, Neovim and two
//! shells in two windows); another project's Codex waits for input; three
//! panes are on screen. Dev-only, behind the `visual-capture` feature.
use super::{DisplayFrame, SnapshotView, browser, decode};
use crate::terminal_painter::NativeFrame;
use anyhow::{Result, anyhow};
use gpui::{Context, Window, point, px};
use herdr_client::protocol::CursorState;
use std::sync::Arc;

const SCOPE: &str = "22222222-2222-4222-8222-222222222222";

fn pane(id: &str, window: &str, name: &str, label: &str, source: &str) -> Result<browser::Choice> {
    Ok(serde_json::from_value(serde_json::json!({
        "paneCount": null, "id": id, "label": label, "windowId": window,
        "windowLabel": name, "displayNameSource": source
    }))?)
}

fn favicon(letter: &str, fill: &str) -> serde_json::Value {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="{fill}"/><text x="8" y="12" font-size="10" font-family="Helvetica" font-weight="700" text-anchor="middle" fill="#fff">{letter}</text></svg>"##
    );
    serde_json::json!({"mime": "image/svg+xml", "data": STANDARD.encode(svg)})
}

/// The fleet, its agents, and the open session's panes and agents.
pub(super) fn with_mock_fleet(mut state: browser::State) -> Result<browser::State> {
    let session = |id: &str, name: &str, live: &str, n: u8, active: bool, icon: Option<_>| {
        let mut s = serde_json::json!({"id": id, "name": name, "sessionId": live,
            "serverId": "default", "paneCount": 2, "active": active,
            "selection": format!("{n}{n}{n}{n}{n}{n}{n}{n}-{n}{n}{n}{n}-4{n}{n}{n}-8{n}{n}{n}-{n}{n}{n}{n}{n}{n}{n}{n}{n}{n}{n}{n}")});
        if let Some(icon) = icon {
            s["favicon"] = icon;
        }
        s
    };
    state.fleet = Some(serde_json::from_value(serde_json::json!({
        "preferences": {"revision": 1, "phase": "ready", "error": null},
        "omittedGroups": 0,
        "groups": [{
            "id": "this-mac", "label": "This Mac", "state": "ready", "conflict": false,
            "collapsed": false, "omittedSessions": 0, "omittedServers": 0,
            "servers": [{"id": "default", "label": "default", "state": "online",
                "generation": SCOPE, "selection": "33333333-3333-4333-8333-333333333333"}],
            "sessions": [
                session("fleet-a", "tmux-ide", "session-a", 4, true, Some(favicon("T", "#2f6f5e"))),
                session("fleet-b", "sfora", "session-b", 5, false, Some(favicon("S", "#3b5fa8"))),
                session("fleet-c", "bezel", "session-c", 6, false, None),
                session("fleet-d", "notes", "session-d", 7, false, None),
            ]
        }]
    }))?);
    let agent = |key: &str, session: &str, pane: &str, name: &str, harness: &str, status: &str| {
        serde_json::json!({"key": key, "sessionId": session, "paneId": pane, "name": name,
            "sessionLabel": "x", "harness": harness, "status": status,
            "attention": status == "BLOCKED", "available": true})
    };
    let mut fleet: super::super::workspace_fleet_agents::Publication = serde_json::from_value(
        serde_json::json!({
            "request": state.request, "scope": 1, "revision": 1, "phase": "live",
            "selectedKey": null, "observedSessions": 4, "totalSessions": 4,
            "truncatedSessions": 0, "truncatedRows": 0, "note": null,
            "rows": [
                agent("codex", "session-b", "pane-x", "Fix flaky watch reconnect test", "codex", "BLOCKED"),
                agent("claude-bezel", "session-c", "pane-y", "Port nav rows to Selection", "claude-code", "DONE"),
            ]
        }),
    )?;
    for (key, session) in [("codex", "session-b"), ("claude-bezel", "session-c")] {
        fleet.sessions.insert(
            key.into(),
            super::super::workspace_fleet_agents::SessionScope {
                machine: "this-mac".into(),
                server: "default".into(),
                generation: SCOPE.into(),
                session: session.into(),
            },
        );
    }
    state.workspace_fleet_agents = Some(fleet);
    state.workspace_agents = Some(serde_json::from_value(serde_json::json!({
        "sessionId": "session-a", "revision": 1, "phase": "live",
        "rows": [agent("claude", "session-a", "pane-claude", "Claude", "claude-code", "WORKING")],
        "observedSessions": 1, "totalSessions": 1, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null
    }))?);
    state.panes = vec![
        pane(
            "pane-claude",
            "w-main",
            "main",
            "Tighten pane header spacing",
            "title",
        )?,
        pane("pane-nvim", "w-main", "main", "nvim", "process")?,
        pane("pane-shell", "w-main", "main", "cargo test", "title")?,
        pane(
            "pane-release",
            "w-release",
            "release",
            "quiet-harbor",
            "generated",
        )?,
    ];
    state.selected_pane = Some("pane-claude".into());
    state.session_tabs = None;
    Ok(state)
}

/// `+two`: a second machine with two sessions, and a third that is away, so
/// the sidebar has machine headings (#1028).
pub(super) fn with_mock_machines(mut state: browser::State) -> Result<browser::State> {
    let session = |id: &str, name: &str, n: u8| {
        serde_json::json!({"id": id, "name": name, "sessionId": id, "serverId": "default",
            "paneCount": 2, "active": false,
            "selection": format!("{0}-{1}-4{2}-8{2}-{0}{1}", format!("{n:x}").repeat(8),
                format!("{n:x}").repeat(4), format!("{n:x}").repeat(3))})
    };
    let group = |id: &str, state: &str, n: u8, sessions: Vec<serde_json::Value>| {
        serde_json::json!({
            "id": id, "label": id, "state": state, "conflict": false,
            "collapsed": false, "omittedSessions": 0, "omittedServers": 0,
            "servers": [{"id": "default", "label": "default", "state": "online",
                "generation": SCOPE, "selection": format!("{n}{n}{n}{n}{n}{n}{n}{n}-3333-4333-8333-333333333333")}],
            "sessions": sessions
        })
    };
    if let Some(fleet) = &mut state.fleet {
        for machine in [
            group(
                "devbox",
                "ready",
                8,
                vec![
                    session("fleet-e", "api-gateway", 10),
                    session("fleet-f", "a-project-with-a-name-that-is-too-long", 11),
                ],
            ),
            group(
                "gpu-1",
                "disconnected",
                9,
                vec![session("fleet-g", "training", 12)],
            ),
        ] {
            fleet.groups.push(serde_json::from_value(machine)?);
        }
    }
    Ok(state)
}

/// What a capture's name sets on the view itself: `+outline` is macOS
/// "Increase contrast", `+scrolled` a Home scrolled 60 pt down.
pub(super) fn adjust(
    view: &mut SnapshotView,
    extras: &[&str],
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    if extras.contains(&"outline") {
        view.chrome.force_contrast(true);
    }
    if extras.contains(&"scrolled") {
        view.prepare_home_filter(cx);
        if let Some(controls) = &view.home_filter {
            controls.page_scroll.set_offset(point(px(0.), px(-60.)));
        }
        window.refresh();
    }
}

/// `+words`: the open project's agents under names that don't say which agent
/// each is: a long title that needs input, an idle title and a chat.
pub(super) fn with_mock_words(mut state: browser::State) -> Result<browser::State> {
    let agent = |pane: &str, name: &str, harness: &str, status: &str, chat: bool| {
        let mut row = serde_json::json!({"key": pane, "sessionId": "session-a", "paneId": pane,
            "name": name, "sessionLabel": "x", "harness": harness, "status": status,
            "attention": status == "BLOCKED", "available": true});
        if chat {
            row["chat"] = serde_json::json!({ "statusText": null });
        }
        row
    };
    state.workspace_agents = Some(serde_json::from_value(serde_json::json!({
        "sessionId": "session-a", "revision": 1, "phase": "live",
        "rows": [
            agent("pane-claude", "Claude", "claude-code", "BLOCKED", false),
            agent("pane-shell", "Codex", "codex", "IDLE", false),
            agent("pane-release", "Release notes", "claude-code", "WORKING", true),
        ],
        "observedSessions": 1, "totalSessions": 1, "truncatedSessions": 0,
        "truncatedRows": 0, "note": null
    }))?);
    for pane in &mut state.panes {
        match pane.id.as_str() {
            "pane-claude" => pane.label = "Rate limiting for the upload route".into(),
            "pane-shell" => pane.label = "Session cookies".into(),
            _ => {}
        }
    }
    Ok(state)
}

/// One run of text in an ANSI colour (None: the default foreground).
type Run<'a> = (&'a str, Option<u8>, bool);

const CLAUDE: &[&[Run]] = &[
    &[
        ("> ", Some(8), false),
        (
            "Make the pane header one quiet line and keep the",
            None,
            false,
        ),
    ],
    &[("  actions on the right.", None, false)],
    &[],
    &[
        ("● ", Some(2), false),
        ("Read", None, true),
        ("(pane_chrome.rs)", None, false),
    ],
    &[("  ⎿  Read 794 lines", Some(8), false)],
    &[],
    &[
        ("● ", Some(2), false),
        (
            "The header row carries the title and two buttons. I'll",
            None,
            false,
        ),
    ],
    &[(
        "  add split right and split down beside zoom and close.",
        None,
        false,
    )],
    &[],
    &[
        ("● ", Some(2), false),
        ("Update", None, true),
        ("(pane_chrome/buttons.rs)", None, false),
    ],
    &[(
        "  ⎿  Updated with 18 additions and 6 removals",
        Some(8),
        false,
    )],
    &[
        ("     61  ", Some(8), false),
        (
            "-        HeaderIntent::Menu => return None,",
            Some(1),
            false,
        ),
    ],
    &[
        ("     61  ", Some(8), false),
        ("+        HeaderIntent::SplitRight => (", Some(2), false),
    ],
    &[
        ("     62  ", Some(8), false),
        (
            "+            \"split-right\", \"icons/split.svg\",",
            Some(2),
            false,
        ),
    ],
    &[],
    &[
        ("● ", Some(2), false),
        ("Bash", None, true),
        ("(cargo test -p tmux-ide-gpui pane_chrome)", None, false),
    ],
    &[("  ⎿  test result: ok. 18 passed; 0 failed", Some(8), false)],
    &[],
    &[
        ("✻ Checking the narrow layout… ", Some(3), false),
        ("(38s · esc to interrupt)", Some(8), false),
    ],
];
const NVIM: &[&[Run]] = &[
    &[
        ("  9 ", Some(8), false),
        ("pub", Some(5), false),
        ("(super) ", None, false),
        ("fn ", Some(5), false),
        ("title_weight", Some(4), false),
        ("(focused: ", None, false),
        ("bool", Some(6), false),
        (") -> ", None, false),
        ("FontWeight", Some(6), false),
        (" {", None, false),
    ],
    &[
        (" 10 ", Some(8), false),
        ("    if", Some(5), false),
        (" focused {", None, false),
    ],
    &[
        (" 11 ", Some(8), false),
        ("        FontWeight", Some(6), false),
        ("::SEMIBOLD", None, false),
    ],
    &[
        (" 12 ", Some(8), false),
        ("    } ", None, false),
        ("else", Some(5), false),
        (" {", None, false),
    ],
    &[
        (" 13 ", Some(8), false),
        ("        FontWeight", Some(6), false),
        ("::NORMAL", None, false),
    ],
    &[(" 14 ", Some(8), false), ("    }", None, false)],
    &[(" 15 ", Some(8), false), ("}", None, false)],
    &[(" 16 ", Some(8), false)],
    &[
        (" 17 ", Some(8), false),
        ("/// Split right, split down, zoom, close.", Some(8), false),
    ],
    &[
        (" 18 ", Some(8), false),
        ("const ", Some(5), false),
        ("SLOT", Some(3), false),
        (": ", None, false),
        ("f32", Some(6), false),
        (" = ", None, false),
        ("28.", Some(3), false),
        (";", None, false),
    ],
    &[("  ~", Some(8), false)],
    &[("  ~", Some(8), false)],
];
const SHELL: &[&[Run]] = &[
    &[
        ("~/Developer/tmux-ide ", Some(2), false),
        ("main ", Some(8), false),
        ("❯ ", Some(5), false),
        ("cargo test -p tmux-ide-gpui sidebar", None, false),
    ],
    &[
        ("   Compiling ", Some(2), true),
        ("tmux-ide-gpui v2.9.20", None, false),
    ],
    &[
        ("    Finished ", Some(2), true),
        (
            "`test` profile [unoptimized + debuginfo] in 41.2s",
            None,
            false,
        ),
    ],
    &[],
    &[
        ("test result: ", None, false),
        ("ok", Some(2), false),
        (". 60 passed; 0 failed; 0 ignored", None, false),
    ],
    &[],
    &[
        ("~/Developer/tmux-ide ", Some(2), false),
        ("main ", Some(8), false),
        ("❯ ", Some(5), false),
    ],
];

fn write(grid: &mut [serde_json::Value], left: usize, top: usize, width: usize, lines: &[&[Run]]) {
    for (dy, runs) in lines.iter().enumerate() {
        let Some(row) = grid
            .get_mut(top + dy)
            .and_then(|r| r["cells"].as_array_mut())
        else {
            continue;
        };
        let mut x = left;
        for (text, color, bold) in runs.iter() {
            for ch in text.chars() {
                if x >= left + width || x >= row.len() {
                    break;
                }
                row[x] = serde_json::json!({
                    "grapheme": ch.to_string(), "width": 1,
                    "attributes": if *bold { 1 } else { 0 },
                    "foreground": color.map_or(serde_json::json!({"kind": "default"}),
                        |index| serde_json::json!({"kind": "indexed", "index": index})),
                    "background": {"kind": "default"}
                });
                x += 1;
            }
        }
    }
}

/// The three visible panes at the window's measured grid: Neovim over a
/// shell on the left, the Claude pane on the right.
pub(super) fn with_mock_panes(
    mut state: browser::State,
    cols: usize,
    rows: usize,
    glyphs: bool,
) -> Result<browser::State> {
    let blank = serde_json::json!({"grapheme": " ", "width": 1, "attributes": 0,
        "foreground": {"kind": "default"}, "background": {"kind": "default"}});
    let mut grid: Vec<_> = (0..rows)
        .map(|_| serde_json::json!({"cells": vec![blank.clone(); cols], "wrapped": false}))
        .collect();
    let left = cols * 47 / 100;
    let top = rows * 55 / 100;
    write(&mut grid, 0, 0, left, NVIM);
    write(&mut grid, 0, top + 1, left, SHELL);
    write(&mut grid, left + 1, 0, cols - left - 1, CLAUDE);
    if glyphs {
        write_glyphs(&mut grid, 0, top + 9, left);
    }
    let mut snapshot: serde_json::Value =
        serde_json::from_slice(include_bytes!("../../../../../fixtures/snapshot.json"))?;
    snapshot["grid"] = grid.into();
    snapshot["cols"] = cols.into();
    snapshot["rows"] = rows.into();
    // On a character, so a capture shows whether it still reads.
    snapshot["cursor"] = serde_json::json!({"x": left + 3, "y": 18, "hidden": false,
        "style": "block", "blink": false});
    let frame = Arc::new(
        decode::frame(&serde_json::to_vec(&snapshot)?)
            .map_err(|error| anyhow!("mock frame: {error}"))?,
    );
    // As the app's own frames are, so the other panes' cursors show (#1028).
    let cursor = |x: usize, y: usize| CursorState {
        x: x as u16,
        y: y as u16,
        visible: true,
        shape: 0,
    };
    state.frame = Some(DisplayFrame::Native(Arc::new(NativeFrame {
        rows: frame.cells.chunks(cols).map(Into::into).collect(),
        width: frame.width,
        height: frame.height,
        cursor: frame.cursor.clone(),
        resting: vec![cursor(4, 3), cursor(2, top + 6)],
    })));
    state.regions = serde_json::from_value(serde_json::json!([
        {"id": "pane-nvim", "left": 0, "top": 0, "width": left, "height": top},
        {"id": "pane-shell", "left": 0, "top": top + 1, "width": left, "height": rows - top - 1},
        {"id": "pane-claude", "left": left + 1, "top": 0, "width": cols - left - 1, "height": rows}
    ]))?;
    Ok(state)
}

/// `+mockhome`: Home with the #746 mockup's fleet. Two machines, nine
/// sessions, five agents (one waiting on the user), and the mockup's favicons
/// and times, so the capture lines up with `home-light.png`. `+again`: the
/// first session on another machine didn't start (#1095).
pub(super) fn with_mock_home(mut state: browser::State, extras: &[&str]) -> Result<browser::State> {
    let token =
        |n: u128| uuid::Uuid::from_u128(0x7460_0000_0000_4000_8000_0000_0000_0000 + n).to_string();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs() as i64;
    let row = |name: &str,
               w: u64,
               p: u64,
               ago: i64,
               n: u128,
               fav: bool,
               active: bool,
               icon: Option<(&str, &str)>| {
        let mut s = serde_json::json!({"id": format!("m-{name}"), "name": name, "paneCount": p,
            "windowCount": w, "lastActivity": now - ago, "favoriteAction": token(100 + n),
            "serverId": "default", "sessionId": format!("${n}"), "selection": token(200 + n),
            "favorite": fav, "active": active});
        if let Some((letter, fill)) = icon {
            s["favicon"] = favicon(letter, fill);
        }
        s
    };
    let local = vec![
        row("tmux-ide", 2, 4, 5, 1, true, true, Some(("T", "#2f6f5e"))),
        row("notes", 1, 2, 3 * 3600, 2, false, false, None),
    ];
    let spark = vec![
        row("sfora", 1, 2, 60, 10, true, false, Some(("S", "#3b5fa8"))),
        row("bezel", 1, 2, 8 * 60, 11, false, false, None),
        row(
            "api",
            2,
            4,
            25 * 60,
            12,
            false,
            false,
            Some(("A", "#b0632e")),
        ),
        row(
            "growth",
            1,
            1,
            3600,
            13,
            false,
            false,
            Some(("G", "#5b8a3a")),
        ),
        row("infra", 2, 3, 26 * 3600, 14, false, false, None),
        row("docs", 1, 1, 30 * 3600, 15, false, false, None),
        row("scratch", 1, 1, 8 * 86_400, 16, false, false, None),
    ];
    state.fleet = Some(serde_json::from_value(serde_json::json!({
        "preferences": {"revision": 1, "phase": "ready", "error": null}, "omittedGroups": 0,
        "groups": [
            {"id": "local", "label": "Local", "state": "ready", "conflict": false, "collapsed": false,
             "collapseAction": token(1), "omittedSessions": 0, "omittedServers": 0,
             "servers": [{"id": "default", "label": "default", "state": "online", "generation": token(2), "selection": token(3)}],
             "sessions": local},
            {"id": "spark", "label": "spark", "state": "ready", "conflict": false, "collapsed": false,
             "collapseAction": token(6), "disconnect": token(7), "omittedSessions": 0, "omittedServers": 0,
             "servers": [{"id": "default", "label": "default", "state": "online", "generation": token(8), "selection": token(9)}],
             "sessions": spark}
        ]
    }))?);
    state.selected_server = Some(browser::fleet::SelectedServer {
        machine_id: "local".into(),
        machine_label: "Local".into(),
        server_id: "default".into(),
        generation: token(2),
        label: "default".into(),
    });
    let a = |key: &str, sid: &str, label: &str, name: &str, harness: &str, status: &str| {
        serde_json::json!(
        {"key": key, "sessionId": sid, "paneId": format!("p-{key}"), "name": name, "sessionLabel": label,
         "harness": harness, "status": status, "attention": status == "BLOCKED", "available": true})
    };
    state.home_agents = Some(serde_json::from_value(serde_json::json!({
    "revision": 1, "phase": "live", "observedSessions": 9, "totalSessions": 9,
    "truncatedSessions": 0, "truncatedRows": 0, "note": null, "rows": [
        a("a1", "$1", "tmux-ide", "Claude", "claude-code", "WORKING"),
        a("a2", "$10", "sfora", "Codex", "codex", "BLOCKED"),
        a("a3", "$11", "bezel", "Claude", "claude-code", "DONE"),
        a("a4", "$12", "api", "Codex", "codex", "IDLE"),
        a("a5", "$12", "api", "Claude", "claude-code", "WORKING"),
    ]}))?);
    state.remote_session =
        extras
            .contains(&"again")
            .then(|| browser::remote_session::RemoteSession {
                machine: "build".into(),
                busy: false,
                notice: Some(
                    "The connection to build dropped. The session may have been created.".into(),
                ),
                next: Some(browser::remote_session::Next::Again { action: token(300) }),
            });
    state.sessions.clear();
    state.surface = browser::Surface::Home;
    Ok(state)
}

/// `+chats` (#896): the mockup's state 6, Home's agents with chats among
/// them: a working chat beside a finished terminal agent, a blocked chat
/// beside a working terminal agent, a chat whose agent exited.
pub(super) fn with_mock_chats(mut state: browser::State) -> Result<browser::State> {
    let a = |key: &str, sid: &str, name: &str, harness: &str, status: &str, chat: Option<&str>| {
        let mut row = serde_json::json!(
        {"key": key, "sessionId": sid, "paneId": format!("p-{key}"), "name": name, "sessionLabel": "x",
         "harness": harness, "status": status, "attention": status == "BLOCKED", "available": true});
        // A chat's key starts with "c", a terminal agent's with "t".
        if key.starts_with('c') {
            row["chat"] = serde_json::json!({ "statusText": chat });
        }
        row
    };
    state.home_agents = Some(serde_json::from_value(serde_json::json!({
    "revision": 1, "phase": "live", "observedSessions": 9, "totalSessions": 9,
    "truncatedSessions": 0, "truncatedRows": 0, "note": null, "rows": [
        a("c1", "$1", "Claude Code", "claude-code", "WORKING", None),
        a("t1", "$1", "Claude", "claude-code", "DONE", None),
        a("c2", "$10", "Claude Code", "claude-code", "BLOCKED", Some("Run pnpm build")),
        a("t2", "$10", "Codex", "codex", "WORKING", None),
        a("c3", "$11", "Port nav rows", "claude-code", "FAILED", Some("Agent exited")),
    ]}))?);
    Ok(state)
}

/// `+crowded` (#1028): the mockup's Home where a narrow row has most to say.
/// A session with more agents than fit, the one that waits listed last, and
/// two sessions too large to open here.
pub(super) fn with_mock_crowd(mut state: browser::State) -> Result<browser::State> {
    let agent = |key: &str, session: &str, name: &str, harness: &str, status: &str| {
        serde_json::json!({"key": key, "sessionId": session, "paneId": format!("p-{key}"),
            "name": name, "sessionLabel": "x", "harness": harness, "status": status,
            "attention": status == "BLOCKED", "available": true})
    };
    let mut waits = agent("a5", "$12", "Upload retries", "claude-code", "BLOCKED");
    waits["chat"] = serde_json::json!({"statusText": "Run pnpm build"});
    state.home_agents = Some(serde_json::from_value(serde_json::json!({
    "revision": 1, "phase": "live", "observedSessions": 9, "totalSessions": 9,
    "truncatedSessions": 0, "truncatedRows": 0, "note": null, "rows": [
        agent("a1", "$1", "Claude", "claude-code", "WORKING"),
        agent("a2", "$10", "Codex", "codex", "IDLE"),
        agent("a3", "$10", "Claude", "claude-code", "DONE"),
        agent("a4", "$10", "Rate limits", "codex", "BLOCKED"),
        waits,
        agent("a6", "$13", "Codex", "codex", "DONE"),
    ]}))?);
    for group in state.fleet.iter_mut().flat_map(|fleet| &mut fleet.groups) {
        for session in &mut group.sessions {
            match session.name.as_str() {
                "growth" => session.pane_count = 38,
                "infra" => (session.pane_count, session.largest_window) = (60, Some(30)),
                _ => {}
            }
        }
    }
    Ok(state)
}

/// `+glyphs`: box drawing, block elements and a powerline prompt under the
/// shell's output, to see that cells still join at the line height.
fn write_glyphs(grid: &mut [serde_json::Value], left: usize, top: usize, width: usize) {
    let cell = |ch: char, fg: Option<u8>, bg: Option<u8>| {
        let color = |c: Option<u8>| {
            c.map_or(
                serde_json::json!({"kind": "default"}),
                |index| serde_json::json!({"kind": "indexed", "index": index}),
            )
        };
        serde_json::json!({"grapheme": ch.to_string(), "width": 1, "attributes": 0,
            "foreground": color(fg), "background": color(bg)})
    };
    let mut put = |y: usize, cells: Vec<serde_json::Value>| {
        if let Some(row) = grid
            .get_mut(top + y)
            .and_then(|r| r["cells"].as_array_mut())
        {
            for (x, c) in cells.into_iter().enumerate().take(width) {
                if let Some(slot) = row.get_mut(left + x) {
                    *slot = c;
                }
            }
        }
    };
    for (y, line) in [
        "┌──┬──┐ ╔══╗ ▛▀▜",
        "│ab│cd│ ║  ║ ▌█▐",
        "├──┼──┤ ╠══╣ ▙▄▟",
        "└──┴──┘ ╚══╝ ░▒▓",
    ]
    .iter()
    .enumerate()
    {
        put(y, line.chars().map(|ch| cell(ch, None, None)).collect());
    }
    // A powerline prompt: coloured segments joined by separators.
    let mut prompt = Vec::new();
    for (text, bg, next) in [
        (" main ", 4u8, Some(2u8)),
        (" ✓ ok ", 2, Some(5)),
        (" 12:00 ", 5, None),
    ] {
        prompt.extend(text.chars().map(|ch| cell(ch, Some(0), Some(bg))));
        prompt.push(cell('\u{e0b0}', Some(bg), next));
    }
    put(5, prompt);
}
