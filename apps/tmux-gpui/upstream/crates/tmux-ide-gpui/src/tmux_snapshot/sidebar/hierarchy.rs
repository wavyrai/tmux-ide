use super::*;
use browser::fleet::{Fleet, Group, Phase, ServerPhase, Session};
fn row(label: String, detail: Option<String>, target: Option<Target>) -> Row {
    Row {
        label,
        pane_count: detail,
        target,
        ..Row::default()
    }
}
/// How a remote machine being retried reads at `now`: as before for the
/// slot's 8 s, then away (`Some(true)`); `None` when it is not away.
fn away_shown(g: &Group, now: std::time::Instant) -> Option<bool> {
    let (since, _) = g.away?;
    Some(now.saturating_duration_since(since) >= crate::tmux_snapshot::connection::WORDS_AFTER)
}
/// A session's heading (#746): the project's name and favicon. An
/// unavailable session keeps its heading and says so.
fn session_row(fleet: &Fleet, g: &Group, s: &Session, now: std::time::Instant) -> Row {
    let server = s
        .server_id
        .as_ref()
        .and_then(|id| g.servers.iter().find(|x| &x.id == id))
        .and_then(|s| {
            s.generation
                .as_ref()
                .map(|generation| (s.id.clone(), generation.clone()))
        });
    let target = if g.state == Phase::Ready && !g.conflict {
        s.selection
            .as_ref()
            .zip(s.session_id.as_ref())
            .map(|(selection, session)| Target::FleetSession {
                machine: g.id.clone(),
                id: s.id.clone(),
                session: session.clone(),
                server,
                selection: selection.clone(),
            })
    } else {
        None
    };
    // r4: a machine being retried is away, not gone; its rows stay listed,
    // quiet for the slot's 8 s and then tagged "away".
    let unavailable = target
        .is_none()
        .then_some(())
        .and_then(|()| match away_shown(g, now) {
            Some(false) => None,
            Some(true) => Some("away".to_owned()),
            None => Some("Unavailable".to_owned()),
        });
    let mut r = row(s.name.clone(), None, target);
    r.kind = Kind::Heading;
    r.favicon = s.favicon.clone();
    r.icon = Some(PROJECT_ICON);
    r.aside = unavailable;
    r.on = (fleet.groups.len() > 1).then(|| g.label.clone());
    r.selected = s.active;
    r.favorite = Some((s.favorite_action.clone(), s.favorite));
    r.away = away_shown(g, now) == Some(true);
    r
}
/// What a machine that isn't connected says after its name.
fn machine_note(g: &Group, now: std::time::Instant) -> Option<String> {
    if g.conflict {
        return Some("Identity conflict".into());
    }
    match away_shown(g, now) {
        _ if g.state == Phase::Ready => None,
        Some(false) => None,
        Some(true) => Some(crate::tmux_snapshot::connection::RECONNECTING.into()),
        None => Some(g.state.label().into()),
    }
}
/// A machine's heading (#1028), as on Home: where there are several, or
/// where this one has something to say.
fn machine_row(fleet: &Fleet, g: &Group, now: std::time::Instant) -> Option<Row> {
    let note = machine_note(g, now);
    (fleet.groups.len() > 1 || note.is_some()).then(|| Row {
        kind: Kind::Machine,
        aside: note,
        away: away_shown(g, now) == Some(true),
        ..row(g.label.clone(), None, None)
    })
}
/// The one fleet session that carries live id `id`: on a ready machine and
/// server-scoped. An unscoped or ambiguous id has none.
fn only<'a>(fleet: &'a Fleet, id: &str) -> Option<&'a Session> {
    let mut found = (fleet.groups.iter())
        .filter(|g| g.state == Phase::Ready && !g.conflict)
        .flat_map(|g| &g.sessions)
        .filter(|s| s.session_id.as_deref() == Some(id));
    let first = found.next().filter(|s| s.server_id.is_some());
    first.filter(|_| found.next().is_none())
}
/// Whether fleet session `s` is the session open in the workspace. No session
/// is marked active until its terminal attaches; the one on its way in stands
/// for itself until then (#1154).
fn open(state: &browser::State, fleet: &Fleet, s: &Session) -> bool {
    let opening = || {
        let mut sessions = fleet.groups.iter().flat_map(|g| &g.sessions);
        !sessions.any(|s| s.active)
            && (state.selected_session.as_ref())
                .and_then(|id| only(fleet, id))
                .is_some_and(|only| std::ptr::eq(only, s))
    };
    state.surface == browser::Surface::Workspace
        && s.session_id.is_some()
        && s.session_id == state.selected_session
        && (s.active || opening())
}
/// Each machine's sessions under its heading (#1028): each session is a
/// project's heading, and the open one lists its panes. Servers and a
/// machine's actions stay on Home.
pub(super) fn rows(state: &browser::State, fleet: &Fleet, now: std::time::Instant) -> Vec<Row> {
    let mut out = Vec::new();
    // The open project's machine leads, and the open project leads on it
    // (#746, owner decision on card 12: open project, then favourites, then
    // by name).
    let leads = |g: &Group| {
        !g.conflict && g.state == Phase::Ready && g.sessions.iter().any(|s| open(state, fleet, s))
    };
    let first = fleet.groups.iter().position(leads);
    let mut groups: Vec<_> = fleet.groups.iter().enumerate().collect();
    groups.sort_by_key(|(at, _)| Some(*at) != first);
    let mut headed = false;
    for (at, g) in groups {
        let heading = machine_row(fleet, g, now);
        headed |= heading.is_some();
        out.extend(heading);
        let lead = |s: &Session| Some(at) == first && open(state, fleet, s);
        let mut sessions: Vec<_> = g.sessions.iter().collect();
        sessions.sort_by(|a, b| {
            lead(b)
                .cmp(&lead(a))
                .then_with(|| b.favorite.cmp(&a.favorite))
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.id.cmp(&b.id))
        });
        for s in sessions {
            let open = open(state, fleet, s);
            let mut heading = session_row(fleet, g, s, now);
            heading.selected |= open;
            out.push(heading);
            if open {
                out.extend(panes::rows(state));
            }
        }
        let offline = g
            .servers
            .iter()
            .filter(|server| server.state == ServerPhase::Offline)
            .count();
        if offline > 0 {
            out.push(row(
                format!(
                    "{} offline",
                    crate::plural::count(offline as u64, "server", "servers")
                ),
                None,
                None,
            ));
        }
        if g.omitted_sessions > 0 || g.omitted_servers > 0 {
            out.push(row(
                format!(
                    "{} · {} omitted",
                    crate::plural::count(g.omitted_sessions, "session", "sessions"),
                    crate::plural::count(g.omitted_servers, "server", "servers")
                ),
                None,
                None,
            ));
        }
    }
    // The current catalog has its own exact Session route. Only deduplicate it
    // against a uniquely acknowledged active machine/server scope, never a bare
    // live ID that could also occur on another machine.
    let active: Vec<_> = fleet
        .groups
        .iter()
        .flat_map(|g| g.sessions.iter().filter(|s| s.active).map(move |s| (g, s)))
        .collect();
    let orphan: Vec<_> = state
        .sessions
        .iter()
        .filter(|catalog| {
            active.len() != 1
                || active[0].1.server_id.is_none()
                || !active[0].0.sessions.iter().any(|s| {
                    s.server_id == active[0].1.server_id
                        && s.session_id.as_ref() == Some(&catalog.id)
                })
        })
        .collect();
    // Until a session is opened, a catalog choice's id is its selection, which
    // a fleet row of the same session carries too (#1154). A selection is
    // never shared, so this holds on every surface and beside any machine.
    let selectable = |id: &str| {
        (fleet.groups.iter())
            .filter(|g| g.state == Phase::Ready && !g.conflict)
            .flat_map(|g| &g.sessions)
            .any(|s| s.session_id.is_some() && s.selection.as_deref() == Some(id))
    };
    // With nothing attached, on Home (#746) or while a session opens, the
    // uniqueness test above can't hold and every catalog session would repeat
    // a project the fleet lists. For display only, a catalog session that
    // exactly one ready, server-scoped fleet session carries by the same live
    // id is dropped; an unscoped or ambiguous id stays, as above.
    let orphan: Vec<_> = orphan
        .into_iter()
        .filter(|s| !selectable(&s.id))
        .filter(|s| only(fleet, &s.id).is_none())
        .collect();
    let mut loose = Vec::new();
    for s in orphan {
        let open = active.is_empty() && state.selected_session.as_ref() == Some(&s.id);
        loose.push(Row {
            label: s.label.clone(),
            selected: open,
            target: Some(Target::Session(s.id.clone())),
            kind: Kind::Heading,
            icon: Some(PROJECT_ICON),
            ..Row::default()
        });
        if open && state.surface == browser::Surface::Workspace {
            loose.extend(panes::rows(state));
        }
    }
    // No machine is known for these: over the first heading, not under the
    // last one.
    let at = if headed { 0 } else { out.len() };
    out.splice(at..at, loose);
    if fleet.omitted_groups > 0 {
        out.push(row(
            format!(
                "{} omitted",
                crate::plural::count(fleet.omitted_groups, "machine", "machines")
            ),
            None,
            None,
        ));
    }
    activity::integrate(state, out)
}
