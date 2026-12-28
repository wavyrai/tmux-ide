//! `+creating`, `+failed`, `+retrying`, `+started`, `+session-menu`,
//! `+session-rename`, `+session-refused`, `+session-sent`,
//! `+session-not-renamed` and `+home-folder` (#1156): a new session from the
//! click to the open window, and a session's name typed where it stands.
use super::{SnapshotView, browser};
use crate::terminal_painter::NativeFrame;
use crate::tmux_snapshot::{DisplayFrame, session_edit::Place};
use gpui::*;
use herdr_client::protocol::CursorState;
use std::sync::Arc;

pub(super) const EXTRAS: [&str; 10] = [
    "creating",
    "failed",
    "retrying",
    "started",
    "session-menu",
    "session-rename",
    "session-refused",
    "session-sent",
    "session-not-renamed",
    "home-folder",
];

pub(super) fn open(
    view: &mut SnapshotView,
    extra: &str,
    window: &mut Window,
    cx: &mut Context<SnapshotView>,
) {
    let home = view.browser_state.surface == browser::Surface::Home;
    let place = if home { Place::Home } else { Place::Sidebar };
    let phase = |phase, error: Option<&str>| browser::CreateSession {
        phase,
        error: error.map(str::to_owned),
        revision: 1,
    };
    match extra {
        "creating" => {
            view.browser_state.create_session = Some(phase(browser::CreatePhase::Pending, None));
        }
        "retrying" => {
            view.new_session_asked = crate::tmux_snapshot::new_session::Asked::Again(
                "The connection dropped. The session may have been created.".into(),
            );
            view.browser_state.create_session = Some(phase(browser::CreatePhase::Pending, None));
        }
        "failed" => {
            view.browser_state.create_session = Some(phase(
                browser::CreatePhase::Failed,
                Some("The connection dropped. The session may have been created."),
            ));
        }
        "started" => started(&mut view.browser_state),
        _ => {
            let session = (view.browser_state.fleet.as_ref())
                .and_then(|fleet| fleet.groups[0].sessions.get(usize::from(!home)))
                .map(|session| session.id.clone());
            let Some(id) = session else { return };
            match extra {
                "session-sent" => return view.name_sent(id, "release-build".into()),
                "session-not-renamed" => {
                    let why = crate::tmux_snapshot::session_edit::OPEN_ELSEWHERE;
                    return view.say_not_renamed(&id, why, cx);
                }
                "home-folder" => {
                    let text = "Couldn't start in “old-web”. The session is in the home folder.";
                    return view.say_of_session(text.into(), cx);
                }
                _ => {}
            }
            if extra == "session-menu" {
                let at = if home { (470., 164.) } else { (96., 428.) };
                view.open_session_menu(&id, place, Some(point(px(at.0), px(at.1))), cx);
                return;
            }
            view.begin_session_rename(&id, place, window, cx);
            let name = if extra == "session-refused" {
                "v2.1"
            } else {
                "release build"
            };
            view.type_session_name(name, window, cx);
            if extra == "session-refused" {
                view.submit_session_name(window, cx);
            }
        }
    }
    view.frame = view.browser_state.frame.clone();
    cx.notify();
}

/// The cells of the mockup's prompt, without the command after it.
const PROMPT: usize = 28;

/// The open project's shell, alone in a session that was just made.
fn started(state: &mut browser::State) {
    let Some(group) = (state.fleet.as_mut()).and_then(|fleet| fleet.groups.first_mut()) else {
        return;
    };
    let mut made = group.sessions[0].clone();
    // The fleet's own word for this machine, which the plus asks for.
    group.id = "local".into();
    group.sessions[0].active = false;
    made.id = "fleet-made".into();
    made.name = "tmux-ide-2".into();
    made.session_id = Some("session-made".into());
    made.favicon = None;
    group.sessions.push(made);
    state.sessions[0].id = "session-made".into();
    state.sessions[0].label = "tmux-ide-2".into();
    state.selected_session = Some("session-made".into());
    state.selected_pane = Some("pane-shell".into());
    state.panes.retain(|pane| pane.id == "pane-shell");
    state.panes[0].label = "zsh".into();
    state.workspace_agents = None;
    state.workspace_fleet_agents = None;
    let Some(shell) = state.regions.iter().find(|r| r.id == "pane-shell").cloned() else {
        return;
    };
    if let Some(DisplayFrame::Native(frame)) = state.frame.clone() {
        let mut rows: Vec<Vec<_>> = frame.rows.iter().map(|row| row.to_vec()).collect();
        let (top, width) = (usize::from(shell.top), usize::from(shell.width));
        let blank = rows[top].last().cloned();
        let prompt: Vec<_> = rows[top][..width.min(PROMPT)].to_vec();
        for (y, row) in rows.iter_mut().enumerate() {
            for (x, cell) in row.iter_mut().enumerate() {
                if let Some(blank) = &blank {
                    *cell = blank.clone();
                }
                if y == 0 && x < prompt.len() {
                    *cell = prompt[x].clone();
                }
            }
        }
        state.frame = Some(DisplayFrame::Native(Arc::new(NativeFrame {
            rows: rows.into_iter().map(Into::into).collect(),
            width: frame.width,
            height: frame.height,
            cursor: frame.cursor.clone().map(|cursor| CursorState {
                x: PROMPT as u16,
                y: 0,
                ..cursor
            }),
            resting: Vec::new(),
        })));
        if let Some(region) = state.regions.iter_mut().find(|r| r.id == "pane-shell") {
            (region.left, region.top) = (0, 0);
            (region.width, region.height) = (frame.width as _, frame.height as _);
        }
    }
    state.regions.retain(|region| region.id == "pane-shell");
}
