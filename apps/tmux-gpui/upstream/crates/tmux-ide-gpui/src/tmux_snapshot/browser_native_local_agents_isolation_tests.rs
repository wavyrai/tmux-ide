#![allow(clippy::unwrap_used)]
//! Card #885: one machine's change touches only that machine's agent rows.
//!
//! The rows are compared as drawn: key, name, session, machine, status and
//! whether a click opens them. A row "rebuilt" is one that changed, appeared
//! or went away between two publications.
use super::*;
use herdr_client::tmux_daemon::{
    AgentActivity, FleetCatalogSessions, ObservedHarness, ObservedNativePane, Session,
};

pub(super) type Drawn = (
    String,
    String,
    String,
    Option<String>,
    String,
    bool,
    Option<home_agents::Chat>,
);
pub(super) fn drawn(roster: &home_agents::Roster, machine: &str) -> Vec<Drawn> {
    roster
        .rows
        .iter()
        .filter(|r| r.machine.as_deref() == Some(machine))
        .map(|r| {
            (
                r.key.clone(),
                r.name.clone(),
                r.session_label.clone(),
                r.machine.clone(),
                r.status.label().to_owned(),
                r.available,
                r.chat.clone(),
            )
        })
        .collect()
}
/// Rows of `machine` that changed, appeared or went away.
pub(super) fn rebuilt(
    before: &home_agents::Roster,
    after: &home_agents::Roster,
    machine: &str,
) -> usize {
    let (was, is) = (drawn(before, machine), drawn(after, machine));
    was.iter().filter(|row| !is.contains(row)).count()
        + is.iter().filter(|row| !was.contains(row)).count()
}
fn scope(machine: &str) -> ServerScope {
    ServerScope {
        server_id: format!("tmux-server.{machine:a<32}"),
        generation: format!("generation-{machine}"),
    }
}
/// One daemon's catalog: one tmux server with `sessions`.
pub(super) fn catalog(machine: &str, sessions: &[&str]) -> FleetCatalog {
    FleetCatalog {
        service_version: None,
        identity: CatalogIdentity {
            instance_id: format!("daemon-{machine}"),
            environment_id: None,
        },
        servers: vec![],
        sessions: vec![FleetCatalogSessions {
            scope: scope(machine),
            sessions: sessions
                .iter()
                .map(|name| Session {
                    live_session_id: format!("live-session.{name:a<20}"),
                    session_name: (*name).into(),
                    workspace_name: Some(format!("workspace-{name}")),
                    pane_count: 1,
                    window_count: None,
                    last_activity: None,
                    favicon: None,
                    largest_window_pane_count: None,
                })
                .collect(),
        }],
    }
}
/// One agent per session, named after it, in a pane of its own.
pub(super) fn observation(context: &Context) -> AgentObservation {
    AgentObservation {
        scope: context.scope.clone(),
        live_session_id: context.live.clone(),
        workspace_name: context.workspace.clone().unwrap(),
        project_name: "Project".into(),
        agents: vec![ObservedAgent {
            id: format!("agent.{}", context.session_label),
            name: format!("{} agent", context.session_label),
            harness: ObservedHarness::ClaudeCode,
            activity: AgentActivity::Running,
            attention: false,
            pane_id: Some(format!("pane.{}", context.session_label)),
            window_id: None,
            native_identity: Some(ObservedNativePane {
                server_epoch: format!("epoch-{}", context.machine),
                pane_birth_id: context.session_label.clone(),
            }),
            interaction_endpoint: None,
            team: None,
            chat: None,
        }],
    }
}
/// The read of every session still loading delivers.
pub(super) fn observe_loading(gate: &mut Gate) {
    let epoch = uuid::Uuid::new_v4();
    gate.epoch = Some(epoch);
    let loading: Vec<Context> = gate
        .slots
        .iter()
        .filter(|s| matches!(s.observed, Observed::Loading))
        .map(|s| s.context.clone())
        .collect();
    for context in loading {
        gate.apply(&context.key, epoch, Ok(observation(&context)));
    }
}
pub(super) fn view(local: &[&str], spark: &[&str], route: uuid::Uuid) -> Vec<Context> {
    let mut view = contexts(&catalog("local", local), "local", "Local", None, true, 32);
    view.extend(contexts(
        &catalog("spark", spark),
        "spark",
        "Spark",
        Some(route),
        true,
        32,
    ));
    view
}
pub(super) fn configure(
    gate: &mut Gate,
    view: Vec<Context>,
    incomplete: usize,
) -> home_agents::Roster {
    let total = view.len();
    gate.configure(view, total, false, incomplete, Instant::now());
    gate.publication()
}

/// A step: what happens, local's sessions, spark's sessions, spark's route,
/// and the machine whose rows must not change.
type Step<'a> = (&'a str, &'a [&'a str], &'a [&'a str], uuid::Uuid, &'a str);

/// Sessions created and ended on one machine, and its route retried, never
/// redraw another machine's rows, and Home never goes back to "Discovering
/// agents…". On v2.9.28 each step marked every slot loading: every row of
/// every machine went, and Home showed "Discovering agents…".
#[test]
fn one_machines_change_rebuilds_no_row_of_another_machine() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(
        &mut gate,
        view(&["alpha", "beta"], &["one", "two"], route),
        0,
    );
    observe_loading(&mut gate);
    let mut shown = gate.publication();
    assert_eq!(shown.rows.len(), 4);
    let retried = uuid::Uuid::new_v4();
    let steps: [Step; 4] = [
        (
            "spark creates a session",
            &["alpha", "beta"],
            &["one", "two", "three"],
            route,
            "local",
        ),
        (
            "spark ends a session",
            &["alpha", "beta"],
            &["two", "three"],
            route,
            "local",
        ),
        (
            "local creates a session",
            &["alpha", "beta", "gamma"],
            &["two", "three"],
            route,
            "spark",
        ),
        (
            "spark's route is retried",
            &["alpha", "beta", "gamma"],
            &["two", "three"],
            retried,
            "local",
        ),
    ];
    for (step, local, spark, route, other) in steps {
        let next = configure(&mut gate, view(local, spark, route), 0);
        assert_eq!(
            rebuilt(&shown, &next, other),
            0,
            "{step}: {other}'s rows were redrawn"
        );
        assert!(
            next.phase != home_agents::Phase::Loading,
            "{step}: Discovering agents…"
        );
        assert!(
            next.rows.len() >= drawn(&shown, other).len(),
            "{step}: rows went away"
        );
        observe_loading(&mut gate);
        shown = gate.publication();
    }
}

/// Owner, 30 Nov 2026: "lets do updating". While agent rows are on screen
/// and a new session is read, Home's status line says "Updating…"; with no
/// rows yet it says "Discovering agents…".
#[test]
fn the_status_says_updating_with_rows_and_discovering_without() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    let first = configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    assert!(first.rows.is_empty());
    assert_eq!(
        first.note.as_deref(),
        Some("Discovering agents…"),
        "first load"
    );
    observe_loading(&mut gate);
    assert_eq!(gate.publication().note, None, "all live");
    let next = configure(&mut gate, view(&["alpha"], &["one", "two"], route), 0);
    assert_eq!(drawn(&next, "local").len(), 1);
    assert_eq!(next.note.as_deref(), Some("Updating…"), "rows on screen");
    // A machine filter on a machine with nothing known yet: no rows drawn.
    let mut alone = Gate::default();
    let spark: Vec<Context> = view(&[], &["one"], route);
    let shown = configure(&mut alone, spark, 0);
    assert!(shown.rows.is_empty());
    assert_eq!(shown.note.as_deref(), Some("Discovering agents…"));
}

/// Card #896: every session's agent is a chat. Alpha's starts waiting on a
/// permission, then finishes: only alpha's row is drawn again, and the chat
/// facts reach it.
#[test]
fn one_chats_change_rebuilds_its_row_and_no_other() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha", "beta"], &["one"], route), 0);
    let epoch = uuid::Uuid::new_v4();
    gate.epoch = Some(epoch);
    let chat = |context: &Context, activity, text: Option<&str>| {
        let mut observed = observation(context);
        let agent = &mut observed.agents[0];
        agent.attention = activity == AgentActivity::Waiting;
        agent.activity = activity;
        agent.chat = Some(herdr_client::tmux_daemon::ObservedChat {
            status_text: text.map(str::to_owned),
        });
        observed
    };
    let contexts: Vec<Context> = gate.slots.iter().map(|s| s.context.clone()).collect();
    for context in &contexts {
        gate.apply(
            &context.key,
            epoch,
            Ok(chat(context, AgentActivity::Running, None)),
        );
    }
    let mut shown = gate.publication();
    assert_eq!(shown.rows.len(), 3);
    assert!(shown.rows.iter().all(|r| r.chat.is_some()));
    let alpha = contexts
        .iter()
        .find(|c| c.session_label == "alpha")
        .unwrap();
    let all = |roster: &home_agents::Roster| {
        let mut rows = drawn(roster, "local");
        rows.extend(drawn(roster, "spark"));
        rows
    };
    for (step, activity, text, status) in [
        (
            "blocked",
            AgentActivity::Waiting,
            Some("Run pnpm build"),
            "Needs input",
        ),
        ("done", AgentActivity::Complete, None, "Done"),
    ] {
        assert!(gate.apply(&alpha.key, epoch, Ok(chat(alpha, activity, text))));
        let next = gate.publication();
        let (was, is) = (all(&shown), all(&next));
        let gone: Vec<_> = was.iter().filter(|r| !is.contains(r)).collect();
        let new: Vec<_> = is.iter().filter(|r| !was.contains(r)).collect();
        assert_eq!((gone.len(), new.len()), (1, 1), "{step}: one row redrawn");
        assert_eq!(new[0].0, gone[0].0, "{step}: the same row, by its key");
        assert_eq!(new[0].1, "alpha agent", "{step}");
        assert_eq!(new[0].4, status, "{step}");
        assert_eq!(
            new[0].6,
            Some(home_agents::Chat {
                status_text: text.map(str::to_owned)
            }),
            "{step}"
        );
        assert_eq!(rebuilt(&shown, &next, "spark"), 0, "{step}");
        shown = next;
    }
}

#[path = "browser_native_local_agents_away_tests.rs"]
mod away;
#[path = "browser_native_local_agents_switch_tests.rs"]
mod switch;
