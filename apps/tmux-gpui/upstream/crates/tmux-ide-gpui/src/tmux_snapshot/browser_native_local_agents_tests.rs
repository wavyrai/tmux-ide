#![allow(clippy::unwrap_used)]
use super::*;
use herdr_client::tmux_daemon::{AgentActivity, ObservedHarness, ObservedNativePane};
pub(super) fn context() -> Context {
    Context {
        machine: "local".into(),
        machine_label: "Local".into(),
        incarnation: None,
        readable: true,
        key: "session-key".into(),
        catalog_identity: CatalogIdentity {
            instance_id: uuid::Uuid::new_v4().to_string(),
            environment_id: None,
        },
        scope: ServerScope {
            server_id: format!("tmux-server.{}", "a".repeat(32)),
            generation: uuid::Uuid::new_v4().to_string(),
        },
        live: format!("live-session.{}", "a".repeat(20)),
        workspace: Some("fixture".into()),
        session_label: "Session".into(),
        server_label: Some("Server".into()),
        reconnecting: false,
    }
}
pub(super) fn agent() -> ObservedAgent {
    ObservedAgent {
        id: "agent.one".into(),
        name: "Build\nagent".into(),
        harness: ObservedHarness::Codex,
        activity: AgentActivity::Running,
        attention: false,
        pane_id: Some("pane.one".into()),
        window_id: None,
        native_identity: Some(ObservedNativePane {
            server_epoch: uuid::Uuid::new_v4().to_string(),
            pane_birth_id: "1".into(),
        }),
        interaction_endpoint: None,
        team: None,
        chat: None,
    }
}
pub(super) fn ready() -> Gate {
    let mut gate = Gate::default();
    let context = context();
    gate.configure(vec![context.clone()], 1, false, 0, Instant::now());
    gate.epoch = Some(uuid::Uuid::new_v4());
    gate.slots[0].epoch = gate.epoch;
    gate.slots[0].observed = Observed::Ready(AgentObservation {
        scope: context.scope,
        live_session_id: context.live,
        workspace_name: context.workspace.unwrap(),
        project_name: "Project".into(),
        agents: vec![agent()],
    });
    gate
}
#[test]
fn observed_rows_keep_context_and_private_revision_bound_selection() {
    let mut gate = ready();
    let roster = gate.publication();
    assert!(roster.valid());
    assert!(roster.phase == home_agents::Phase::Live);
    assert_eq!(roster.rows[0].name, "Buildagent");
    assert_eq!(roster.rows[0].server_label.as_deref(), Some("Server"));
    assert!(roster.rows[0].available);
    assert!(gate.resolve(&roster.rows[0].key, roster.revision).is_some());
    let updated = gate.publication();
    assert!(updated.revision > roster.revision);
    assert!(gate.resolve(&roster.rows[0].key, roster.revision).is_some());
    assert!(
        gate.resolve(&roster.rows[0].key, roster.revision - 1)
            .is_none()
    );
    assert!(
        gate.resolve(&roster.rows[0].key, updated.revision + 1)
            .is_none()
    );
    assert!(gate.resolve("unknown", updated.revision).is_none());
    // A newer observation of the same agent in the same pane keeps the row
    // (#764): a click on the row as painted still resolves.
    gate.slots[0].epoch = Some(uuid::Uuid::new_v4());
    let refreshed = gate.publication();
    assert_eq!(refreshed.rows[0].key, roster.rows[0].key);
    assert!(gate.resolve(&roster.rows[0].key, roster.revision).is_some());
}
#[test]
fn unproven_agents_are_visible_but_cannot_be_opened() {
    let mut gate = ready();
    let Observed::Ready(value) = &mut gate.slots[0].observed else {
        unreachable!()
    };
    value.agents[0].native_identity = None;
    let roster = gate.publication();
    assert!(roster.valid());
    assert!(!roster.rows[0].available);
    assert!(gate.resolve(&roster.rows[0].key, roster.revision).is_none());
}
#[test]
fn hiding_or_changing_scope_revokes_rows_and_selection() {
    for suspend in [true, false] {
        let mut gate = ready();
        let roster = gate.publication();
        if suspend {
            assert!(gate.suspend());
            assert!(gate.due.is_none());
        } else {
            let mut next = gate.contexts[0].clone();
            next.scope.generation = uuid::Uuid::new_v4().to_string();
            assert!(gate.configure(vec![next], 1, false, 0, Instant::now()));
            assert!(gate.publication().phase == home_agents::Phase::Loading);
        }
        assert!(gate.resolve(&roster.rows[0].key, roster.revision).is_none());
    }
}
#[test]
fn large_catalogs_and_rosters_are_bounded_and_honestly_partial() {
    let mut gate = ready();
    let ctx = gate.contexts[0].clone();
    gate.configure(
        (0..40)
            .map(|i| {
                let mut c = ctx.clone();
                c.key = i.to_string();
                c
            })
            .collect(),
        40,
        false,
        0,
        Instant::now(),
    );
    assert_eq!(gate.contexts.len(), 32);
    for slot in &mut gate.slots {
        slot.observed = Observed::Ready(AgentObservation {
            scope: slot.context.scope.clone(),
            live_session_id: slot.context.live.clone(),
            workspace_name: "fixture".into(),
            project_name: "Project".into(),
            agents: (0..64)
                .map(|i| {
                    let mut a = agent();
                    a.id = i.to_string();
                    a.attention = i == 63;
                    a
                })
                .collect(),
        });
    }
    gate.epoch = Some(uuid::Uuid::new_v4());
    let roster = gate.publication();
    assert!(roster.valid());
    assert_eq!(roster.rows.len(), 256);
    assert_eq!(roster.truncated_rows, 1792);
    assert_eq!(roster.truncated_sessions, 8);
    assert!(roster.phase == home_agents::Phase::Partial);
    assert!(roster.rows[0].attention);
}

#[test]
fn machine_and_incarnation_distinguish_identical_session_identifiers() {
    use herdr_client::tmux_daemon::{FleetCatalogSessions, Session};
    let c = context();
    let catalog = FleetCatalog {
        service_version: None,
        identity: c.catalog_identity.clone(),
        servers: vec![],
        sessions: vec![FleetCatalogSessions {
            scope: c.scope.clone(),
            sessions: vec![Session {
                live_session_id: c.live.clone(),
                session_name: "Same session".into(),
                workspace_name: c.workspace.clone(),
                pane_count: 1,
                window_count: None,
                last_activity: None,
                favicon: None,
                largest_window_pane_count: None,
            }],
        }],
    };
    let a = contexts(&catalog, "local", "Local", None, true, 32).remove(0);
    let b = contexts(
        &catalog,
        "remote",
        "Remote",
        Some(uuid::Uuid::new_v4()),
        true,
        32,
    )
    .remove(0);
    let replacement = contexts(
        &catalog,
        "remote",
        "Remote",
        Some(uuid::Uuid::new_v4()),
        true,
        32,
    )
    .remove(0);
    assert_ne!(a.key, b.key);
    assert_ne!(b.key, replacement.key);
    let mut gate = ready();
    gate.contexts = vec![a.clone(), b.clone()];
    gate.total = 2;
    let Observed::Ready(value) = &gate.slots[0].observed else {
        unreachable!()
    };
    let result = value.clone();
    gate.slots = vec![
        Slot {
            context: a,
            observed: Observed::Ready(result.clone()),
            epoch: None,
            last_known: false,
        },
        Slot {
            context: b,
            observed: Observed::Ready(result),
            epoch: None,
            last_known: false,
        },
    ];
    let roster = gate.publication();
    assert!(roster.valid());
    assert_eq!(roster.rows.len(), 2);
    assert_ne!(roster.rows[0].machine_label, roster.rows[1].machine_label);
    // Each row names its machine, so a live id repeated on another machine
    // never joins the wrong session (#366).
    let machines: std::collections::BTreeSet<_> =
        roster.rows.iter().map(|r| r.machine.clone()).collect();
    assert_eq!(
        machines,
        [Some("local".to_owned()), Some("remote".to_owned())]
            .into_iter()
            .collect()
    );
    let old = roster
        .rows
        .iter()
        .find(|r| r.machine_label.as_deref() == Some("Remote"))
        .unwrap();
    assert_eq!(
        gate.resolve(&old.key, roster.revision).unwrap().0.machine,
        "remote"
    );
    assert!(gate.configure(vec![replacement], 1, false, 0, Instant::now()));
    assert!(gate.resolve(&old.key, roster.revision).is_none());
}
#[test]
fn failed_routes_revoke_rows_and_incomplete_fleet_is_not_reported_live() {
    let mut gate = ready();
    let old = gate.publication();
    let mut c = gate.contexts[0].clone();
    c.readable = false;
    assert!(gate.configure(vec![c], 1, false, 1, Instant::now()));
    assert!(gate.resolve(&old.rows[0].key, old.revision).is_none());
    assert!(gate.publication().phase == home_agents::Phase::Unavailable);
    gate.configure(vec![], 0, false, 1, Instant::now());
    assert!(gate.publication().phase == home_agents::Phase::Partial);
}

#[path = "browser_native_local_agents_drop_tests.rs"]
mod drop_link;
#[path = "browser_native_local_agents_isolation_tests.rs"]
mod isolation;
#[path = "browser_native_local_agent_recovery_tests.rs"]
mod recovery;

#[test]
fn filtering_precedes_row_limit_and_omitted_rows_lose_selection_rights() {
    let mut gate = ready();
    let ctx = gate.contexts[0].clone();
    gate.configure(
        (0..5)
            .map(|i| {
                let mut c = ctx.clone();
                c.key = format!("context-{i}");
                c
            })
            .collect(),
        5,
        false,
        0,
        Instant::now(),
    );
    for slot in &mut gate.slots {
        slot.observed = Observed::Ready(AgentObservation {
            scope: slot.context.scope.clone(),
            live_session_id: slot.context.live.clone(),
            workspace_name: "fixture".into(),
            project_name: "Project".into(),
            agents: (0..64)
                .map(|i| {
                    let mut a = agent();
                    a.id = format!("agent-{i:02}");
                    a.name = format!("Agent {i}");
                    a
                })
                .collect(),
        });
    }
    gate.epoch = Some(uuid::Uuid::new_v4());
    let filtered = gate.publication_matching(|c, _, a| c.key == "context-4" && a.id == "agent-63");
    assert_eq!(filtered.rows.len(), 1);
    assert_eq!(filtered.truncated_rows, 0);
    let key = filtered.rows[0].key.clone();
    assert!(gate.resolve(&key, filtered.revision).is_some());
    let all = gate.publication();
    assert_eq!(all.rows.len(), 256);
    assert_eq!(all.truncated_rows, 64);
    assert!(all.rows.iter().all(|r| r.key != key));
    assert!(gate.resolve(&key, filtered.revision).is_none());
    assert_eq!(gate.published.len(), 256);
    let restored = gate.publication_matching(|c, _, a| c.key == "context-4" && a.id == "agent-63");
    assert!(gate.resolve(&key, filtered.revision).is_none());
    assert!(gate.resolve(&key, restored.revision).is_some());
    assert_eq!(gate.published.len(), 1);
}

/// Card #703: on a daemon that pushes agent changes the 5 s re-read stops, and
/// the daemon's notice re-reads at once. Any session elsewhere keeps the timer.
#[test]
fn a_pushing_daemon_replaces_the_agent_timer_with_its_notices() {
    let finish_cycle = |gate: &mut Gate| {
        gate.cycle = true;
        gate.due = None;
        gate.poll(false, Instant::now());
    };
    let mut gate = Gate::default();
    gate.configure(vec![context()], 1, false, 0, Instant::now());
    gate.pushed(&["local".to_owned()].into(), false);
    finish_cycle(&mut gate);
    assert!(gate.due.is_none(), "a pushed cycle scheduled a re-read");
    gate.pushed(&["local".to_owned()].into(), true);
    assert!(gate.due.is_some_and(|due| due <= Instant::now()));

    gate.pushed(&Default::default(), false);
    finish_cycle(&mut gate);
    assert!(gate.due.is_some_and(|due| due > Instant::now()));

    let mut remote = context();
    remote.machine = "remote".into();
    let mut gate = Gate::default();
    gate.configure(vec![context(), remote], 2, false, 0, Instant::now());
    gate.pushed(&["local".to_owned()].into(), false);
    finish_cycle(&mut gate);
    assert!(gate.due.is_some(), "a remote session lost its re-read");
}

/// Card #716: a re-read keeps the shown rows until each replacement arrives,
/// and the same agents again do not publish. #764 (PM, 14 Nov): a change of
/// an agent's state keeps its row key, so a click on the row as painted still
/// opens it; only the agent in another pane is another row, and a click on
/// the old one is refused, never opened in the new pane.
#[test]
fn a_reread_keeps_rows_and_a_change_of_state_keeps_the_key() {
    let mut gate = ready();
    let shown = gate.publication();
    let Observed::Ready(observation) = &gate.slots[0].observed else {
        unreachable!()
    };
    let observation = observation.clone();
    gate.refresh_slots();
    let reloading = gate.publication();
    assert_eq!(reloading.rows.len(), 1, "the rows blanked while reloading");
    assert_eq!(reloading.rows[0].key, shown.rows[0].key);
    assert!(reloading.phase == home_agents::Phase::Live);

    let key = gate.slots[0].context.key.clone();
    let next = uuid::Uuid::new_v4();
    gate.epoch = Some(next);
    assert!(
        !gate.apply(&key, next, Ok(observation.clone())),
        "the same agents published"
    );
    let same = gate.publication();
    assert_eq!(same.rows[0].key, shown.rows[0].key);
    assert!(gate.resolve(&shown.rows[0].key, same.revision).is_some());

    let mut blocked = observation.clone();
    blocked.agents[0].attention = true;
    blocked.agents[0].activity = AgentActivity::Idle;
    assert!(
        !gate.apply(&key, uuid::Uuid::new_v4(), Ok(blocked.clone())),
        "an old batch applied"
    );
    assert!(gate.apply(&key, next, Ok(blocked)), "a change was dropped");
    let changed = gate.publication();
    assert!(changed.rows[0].attention);
    assert_eq!(
        changed.rows[0].key, shown.rows[0].key,
        "a change of state re-keyed"
    );
    assert!(gate.resolve(&shown.rows[0].key, shown.revision).is_some());
    assert!(gate.moved(&shown.rows[0].key).is_none());

    // The same agent in another pane: a new row, and the old one is refused.
    let mut elsewhere = observation;
    elsewhere.agents[0]
        .native_identity
        .as_mut()
        .unwrap()
        .pane_birth_id = "2".into();
    let later = uuid::Uuid::new_v4();
    gate.epoch = Some(later);
    assert!(gate.apply(&key, later, Ok(elsewhere)));
    let moved = gate.publication();
    assert_ne!(moved.rows[0].key, shown.rows[0].key);
    assert!(gate.resolve(&shown.rows[0].key, moved.revision).is_none());
    assert_eq!(gate.moved(&shown.rows[0].key), Some(AGENT_MOVED));
    assert!(gate.moved("unknown").is_none());
}

/// #764: a click on a row whose agent moved to another pane is refused with
/// a notice, not dropped without a word.
#[test]
fn a_click_on_an_agent_that_moved_says_so() {
    let (mut local, _events) = reconnect::tests::attached();
    local.state.surface = Surface::Home;
    local.foreground = true;
    local.stage = None;
    local.agents = ready();
    let shown = local.agents.publication();
    let key = local.agents.slots[0].context.key.clone();
    let Observed::Ready(observed) = &local.agents.slots[0].observed else {
        unreachable!()
    };
    let mut elsewhere = observed.clone();
    elsewhere.agents[0]
        .native_identity
        .as_mut()
        .unwrap()
        .pane_birth_id = "2".into();
    let later = uuid::Uuid::new_v4();
    local.agents.epoch = Some(later);
    assert!(local.agents.apply(&key, later, Ok(elsewhere)));
    let moved = local.agents.publication();
    let from = local.state.request;
    local
        .open_agent(Command::OpenAgent {
            request: from + 1,
            from_request: from,
            roster_revision: moved.revision,
            key: shown.rows[0].key.clone(),
        })
        .unwrap();
    assert_eq!(local.state.home_notice.as_deref(), Some(AGENT_MOVED));
    assert!(local.stage.is_none(), "nothing was opened");
}

/// Review round 1, item 1: rows now outlive a re-read, so a re-read that
/// fails is what retires them. It drops the session's rows and its old keys
/// stop resolving, so a revoked or unreadable session can't be opened.
#[test]
fn a_failed_reread_drops_the_shown_rows_and_their_keys() {
    let mut gate = ready();
    let shown = gate.publication();
    assert_eq!(shown.rows.len(), 1);
    let (key, live) = (
        gate.slots[0].context.key.clone(),
        gate.slots[0].context.live.clone(),
    );
    let next = uuid::Uuid::new_v4();
    gate.epoch = Some(next);
    gate.refresh_slots();
    let failure = herdr_client::tmux_daemon::AgentObservationError::Read(
        herdr_client::tmux_daemon::Error::RecordChanged,
    );
    assert!(
        gate.apply(&key, next, Err(failure)),
        "a failed re-read changed nothing"
    );
    let after = gate.publication();
    assert!(
        after.rows.iter().all(|row| row.session_id != live),
        "a session that failed to read kept its rows"
    );
    assert!(
        gate.resolve(&shown.rows[0].key, after.revision).is_none(),
        "a row from a failed read can still be opened"
    );
}

fn endpoint(lifetime: &str, semantic: &str) -> herdr_client::tmux_daemon::ObservedPaneEndpoint {
    serde_json::from_value(serde_json::json!({
        "kind": "pane",
        "environmentId": "env",
        "serverScope": {"serverId": "s", "generation": "g"},
        "paneLifetimeId": lifetime,
        "workspaceName": "w",
        "semanticPaneId": semantic,
    }))
    .unwrap()
}

/// Review of 8f3e460f (blocking 1): an agent proven only by its interaction
/// endpoint (the daemon sends no native identity while the native epoch
/// changes, or before the pane has a birth id) that comes back in another
/// pane under the same agent id must not keep its row key.
#[test]
fn an_agent_proven_by_its_endpoint_alone_that_moved_is_another_row() {
    let mut gate = ready();
    let key = gate.slots[0].context.key.clone();
    let Observed::Ready(observation) = &gate.slots[0].observed else {
        unreachable!()
    };
    let mut first = observation.clone();
    first.agents[0].native_identity = None;
    first.agents[0].interaction_endpoint = Some(endpoint("life-1", "pane.one"));
    let e1 = uuid::Uuid::new_v4();
    gate.epoch = Some(e1);
    assert!(gate.apply(&key, e1, Ok(first.clone())));
    let shown = gate.publication();
    assert!(shown.rows[0].available, "endpoint-only agent is openable");
    let mut moved = first;
    moved.agents[0].pane_id = Some("pane.two".into());
    moved.agents[0].interaction_endpoint = Some(endpoint("life-2", "pane.two"));
    let e2 = uuid::Uuid::new_v4();
    gate.epoch = Some(e2);
    assert!(gate.apply(&key, e2, Ok(moved)));
    let now = gate.publication();
    let resolved = gate.resolve(&shown.rows[0].key, now.revision);
    assert!(
        resolved.is_none(),
        "a click on the old row opens the new pane"
    );
    assert_eq!(gate.moved(&shown.rows[0].key), Some(AGENT_MOVED));
}

/// Each proof alone tells the pane apart: the same lifetime under another
/// pane id, and the same pane id with a new lifetime (the pane was closed
/// and a configured pane of the same id opened).
#[test]
fn each_proof_of_an_endpoint_only_pane_alone_makes_another_row() {
    for (pane, lifetime) in [("pane.two", "life-1"), ("pane.one", "life-2")] {
        let mut gate = ready();
        let key = gate.slots[0].context.key.clone();
        let Observed::Ready(observation) = &gate.slots[0].observed else {
            unreachable!()
        };
        let mut first = observation.clone();
        first.agents[0].native_identity = None;
        first.agents[0].pane_id = Some("pane.one".into());
        first.agents[0].interaction_endpoint = Some(endpoint("life-1", "pane.one"));
        let e1 = uuid::Uuid::new_v4();
        gate.epoch = Some(e1);
        assert!(gate.apply(&key, e1, Ok(first.clone())));
        let shown = gate.publication();
        let mut next = first;
        next.agents[0].pane_id = Some(pane.into());
        next.agents[0].interaction_endpoint = Some(endpoint(lifetime, pane));
        let e2 = uuid::Uuid::new_v4();
        gate.epoch = Some(e2);
        assert!(gate.apply(&key, e2, Ok(next)));
        let now = gate.publication();
        assert!(
            gate.resolve(&shown.rows[0].key, now.revision).is_none(),
            "{pane} {lifetime}: the old row opens the new pane"
        );
        assert_eq!(
            gate.moved(&shown.rows[0].key),
            Some(AGENT_MOVED),
            "{pane} {lifetime}"
        );
    }
}

/// Review of 8f3e460f (item 3): the same pane that only lost its native
/// identity is refused too, but not as "another pane".
#[test]
fn the_same_pane_without_its_proof_is_refused_as_unconfirmed() {
    let mut gate = ready();
    let shown = gate.publication();
    let key = gate.slots[0].context.key.clone();
    let Observed::Ready(observation) = &gate.slots[0].observed else {
        unreachable!()
    };
    let mut unproven = observation.clone();
    unproven.agents[0].native_identity = None;
    unproven.agents[0].interaction_endpoint = Some(endpoint("life-1", "pane.one"));
    let next = uuid::Uuid::new_v4();
    gate.epoch = Some(next);
    assert!(gate.apply(&key, next, Ok(unproven)));
    let now = gate.publication();
    assert!(gate.resolve(&shown.rows[0].key, now.revision).is_none());
    assert_eq!(gate.moved(&shown.rows[0].key), Some(AGENT_UNCONFIRMED));
}

/// #764 on a workspace: the same refusal, in the status line, which the next
/// agent that opens puts back as it was (review of 8f3e460f, item 2).
#[test]
fn a_click_on_a_moved_agent_in_a_workspace_says_so_in_the_status() {
    let (mut local, _events) = reconnect::tests::attached();
    local.state.surface = Surface::Workspace;
    local.foreground = true;
    local.stage = None;
    local.state.status = "Connected".into();
    local.agents = ready();
    let shown = local.agents.publication();
    let session = local.agents.slots[0].context.live.clone();
    local.state.selected_session = Some(session.clone());
    let key = local.agents.slots[0].context.key.clone();
    let Observed::Ready(observed) = &local.agents.slots[0].observed else {
        unreachable!()
    };
    let mut elsewhere = observed.clone();
    elsewhere.agents[0]
        .native_identity
        .as_mut()
        .unwrap()
        .pane_birth_id = "2".into();
    let later = uuid::Uuid::new_v4();
    local.agents.epoch = Some(later);
    assert!(local.agents.apply(&key, later, Ok(elsewhere)));
    let moved = local.agents.publication();
    let from = local.state.request;
    let click = |key: &str| Command::OpenWorkspaceAgent {
        request: from + 1,
        from_request: from,
        roster_revision: moved.revision,
        key: key.to_owned(),
        session_id: session.clone(),
    };
    local.open_agent(click(&shown.rows[0].key)).unwrap();
    assert_eq!(local.state.status, AGENT_MOVED);
    assert_eq!(
        local.state.request, from,
        "a workspace click is not navigation"
    );
    assert!(local.stage.is_none(), "nothing was opened");
    // The row as it is now opens, and the refusal leaves the status line.
    let context = local.agents.slots[0].context.clone();
    local.catalog_identity = Some(context.catalog_identity.clone());
    local.targets.insert(
        "agent-session".into(),
        Target {
            scope: context.scope.clone(),
            live: context.live.clone(),
        },
    );
    local.open_agent(click(&moved.rows[0].key)).unwrap();
    assert!(
        matches!(local.stage, Some(Stage::AgentOpen { .. })),
        "the current row did not open"
    );
    assert_ne!(local.state.status, AGENT_MOVED);
    assert!(local.agents.refused_status.is_none());
}

/// Card #896: a chat's facts reach its row, its words cut to the roster's
/// display bounds and an empty one dropped; a terminal agent's row has none.
#[test]
fn a_chats_facts_reach_its_row_within_the_display_bounds() {
    let mut gate = ready();
    assert_eq!(gate.publication().rows[0].chat, None, "a terminal agent");
    let long = format!("Run\n{}", "x".repeat(200));
    for (text, shown) in [
        (
            Some("Run pnpm build".to_owned()),
            Some("Run pnpm build".to_owned()),
        ),
        (Some(long), Some(format!("Run{}", "x".repeat(157)))),
        (Some("\n".to_owned()), None),
        (None, None),
    ] {
        let Observed::Ready(observed) = &mut gate.slots[0].observed else {
            panic!("ready");
        };
        observed.agents[0].chat = Some(herdr_client::tmux_daemon::ObservedChat {
            status_text: text.clone(),
        });
        let roster = gate.publication();
        assert!(roster.valid(), "{text:?}");
        assert_eq!(
            roster.rows[0].chat,
            Some(home_agents::Chat { status_text: shown }),
            "{text:?}"
        );
    }
}
/// #1190: an agent of a type or in a state that only a later daemon knows is
/// listed as "Agent" without a state, and opens. Whether it waits for you is
/// said apart from the state, so that still shows.
#[test]
fn an_agent_of_a_later_daemon_is_listed_without_a_state() {
    for (attention, words) in [(false, "Unknown"), (true, "Needs input")] {
        let mut gate = ready();
        let Observed::Ready(result) = &mut gate.slots[0].observed else {
            panic!()
        };
        result.agents[0].harness = ObservedHarness::Unknown;
        result.agents[0].activity = AgentActivity::Unknown;
        result.agents[0].attention = attention;
        let roster = gate.publication();
        let row = &roster.rows[0];
        assert_eq!(row.harness.as_deref(), Some("agent"));
        assert_eq!(
            crate::tmux_snapshot::agent_indicator::state_label(row, false),
            words
        );
        assert!(row.available);
    }
}
