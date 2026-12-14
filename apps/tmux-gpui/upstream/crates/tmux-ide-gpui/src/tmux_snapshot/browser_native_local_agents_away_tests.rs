#![allow(clippy::unwrap_used)]
//! Card #885: a new session is the only one read, and an away machine keeps
//! its rows as last known. These use the fix's own fields (`reconnecting`,
//! `partial`, `unread`), so they can't build on v2.9.28; their proof is the
//! mutants on the card.
use super::super::super::quiet_link_fixture::window;
use super::*;

/// A session created on one machine keeps every other session's rows as
/// they are and reads only the new session.
#[test]
fn a_new_session_is_the_only_one_read() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    observe_loading(&mut gate);
    let before = gate.publication();
    let next = configure(&mut gate, view(&["alpha"], &["one", "two"], route), 0);
    assert_eq!(rebuilt(&before, &next, "local"), 0);
    assert_eq!(
        rebuilt(&before, &next, "spark"),
        0,
        "the new session has no rows yet"
    );
    let unread: Vec<_> = gate
        .contexts
        .iter()
        .filter(|c| gate.unread(&c.key))
        .map(|c| c.session_label.clone())
        .collect();
    assert_eq!(unread, ["two"]);
    assert!(gate.partial, "the next read covers only the new session");
    assert!(gate.due.is_some());
    let source = CatalogSource::Local(PathBuf::from("/nonexistent-885/daemon.json"));
    gate.sources = BTreeMap::from([("local".into(), source.clone()), ("spark".into(), source)]);
    let read: Vec<_> = (gate.requests(true).into_iter())
        .map(|r| r.workspace_name)
        .collect();
    assert_eq!(read, ["workspace-two"], "only the new session is read");
    assert_eq!(gate.requests(false).len(), 3, "a full read covers all");
}

/// Another route to the same daemon (a retry that answered at once): the
/// rows stay, last known and not clickable, and the tab waits, until this
/// route reads them again.
#[test]
fn rows_from_another_route_to_the_same_daemon_are_last_known() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    observe_loading(&mut gate);
    gate.epoch = Some(uuid::Uuid::new_v4());
    let tab = |gate: &Gate| {
        let c = gate.contexts.iter().find(|c| c.machine == "spark").unwrap();
        matches!(
            gate.tab_observation("spark", &c.catalog_identity, &c.scope, &c.live),
            TabObservation::Ready(..)
        )
    };
    assert!(tab(&gate));
    let next = configure(
        &mut gate,
        view(&["alpha"], &["one"], uuid::Uuid::new_v4()),
        0,
    );
    let rows = drawn(&next, "spark");
    assert!(rows.len() == 1 && !rows[0].5, "kept, not clickable");
    assert!(!tab(&gate), "the tab waits for the re-read");
    let key = gate
        .contexts
        .iter()
        .find(|c| c.machine == "spark")
        .unwrap()
        .key
        .clone();
    assert!(gate.unread(&key));
    assert!(drawn(&next, "local").iter().all(|row| row.5));
}

/// A machine that is away keeps its rows, as last known and not clickable;
/// back on another route to the same daemon they stay until read again. A
/// machine the user disconnected loses its rows. The other machine's rows
/// never change.
#[test]
fn an_away_machine_keeps_its_rows_as_last_known_until_read_again() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one", "two"], route), 0);
    observe_loading(&mut gate);
    let live = gate.publication();
    let spark_key = drawn(&live, "spark")[0].0.clone();
    assert!(gate.resolve(&spark_key, live.revision).is_some());

    let away = |route, readable, reconnecting| -> Vec<Context> {
        view(&["alpha"], &["one", "two"], route)
            .into_iter()
            .map(|c| {
                if c.machine == "spark" {
                    Context {
                        readable,
                        reconnecting,
                        ..c
                    }
                } else {
                    c
                }
            })
            .collect()
    };
    let shown = configure(&mut gate, away(route, false, true), 1);
    assert_eq!(rebuilt(&live, &shown, "local"), 0);
    let kept = drawn(&shown, "spark");
    assert_eq!(kept.len(), 2, "the away machine's rows stay");
    assert!(kept.iter().all(|row| !row.5), "but they can't be opened");
    assert!(gate.resolve(&spark_key, shown.revision).is_none());
    assert!(shown.phase != home_agents::Phase::Loading);
    gate.refresh_slots();
    assert_eq!(
        drawn(&gate.publication(), "spark").len(),
        2,
        "a read keeps them"
    );

    // The retry answers on a new route to the same daemon.
    let retried = uuid::Uuid::new_v4();
    let back = configure(&mut gate, away(retried, true, false), 0);
    assert_eq!(rebuilt(&live, &back, "local"), 0);
    assert!(
        drawn(&back, "spark").iter().all(|row| !row.5),
        "last known until read"
    );
    assert!(gate.partial);
    let epoch = uuid::Uuid::new_v4();
    gate.epoch = Some(epoch);
    for context in gate.contexts.clone() {
        if gate.unread(&context.key) {
            assert!(gate.apply(&context.key, epoch, Ok(observation(&context))));
        }
    }
    let fresh = gate.publication();
    assert_eq!(rebuilt(&live, &fresh, "local"), 0);
    let rows = drawn(&fresh, "spark");
    assert!(
        rows.len() == 2 && rows.iter().all(|row| row.5),
        "live again"
    );
    assert!(gate.resolve(&rows[0].0, fresh.revision).is_some());

    // Disconnected by the user: nothing to come back for.
    let gone = configure(&mut gate, away(retried, false, false), 1);
    assert!(drawn(&gone, "spark").is_empty());
    assert_eq!(rebuilt(&fresh, &gone, "local"), 0);
}

/// Back from a drop on a changed set of sessions: the kept rows are last
/// known, so every session is read again, not only the new one.
#[test]
fn after_a_drop_a_changed_set_reads_every_session_again() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    observe_loading(&mut gate);
    gate.pause();
    let shown = configure(&mut gate, view(&["alpha"], &["one", "two"], route), 0);
    assert_eq!(drawn(&shown, "local").len(), 1, "the rows stay");
    assert!(gate.last_known(), "last known until the re-read completes");
    assert!(!gate.partial, "every session is read again");
    assert!(gate.due.is_some());
}

/// Review item 1: the seam where it is wired. A saved machine's lane ends
/// with the daemon's Close frame; the next agent tick builds its contexts from
/// the fleet route, and its rows stay on Home, not clickable, while the other
/// machine's rows are not redrawn.
#[test]
fn a_saved_machine_whose_lane_closes_keeps_its_rows_on_home() {
    let (mut local, _events) = window(false);
    local.foreground = false;
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one", "two"], route), 1);
    observe_loading(&mut gate);
    gate.catalog = (gate.contexts.iter())
        .filter(|c| c.machine == "local")
        .cloned()
        .collect();
    gate.catalog_total = 1;
    let before = gate.publication();
    assert_eq!(drawn(&before, "spark").len(), 2);
    local.agents = gate;
    local.state.home_agents = Some(before.clone());
    local.background_fleet.away_for_test(
        "spark",
        "Spark",
        route,
        catalog("spark", &["one", "two"]),
    );
    local.agent_tick().unwrap();
    let shown = local.state.home_agents.clone().unwrap();
    assert!(shown.phase != home_agents::Phase::Loading);
    assert_eq!(rebuilt(&before, &shown, "local"), 0);
    let kept = drawn(&shown, "spark");
    assert_eq!(kept.len(), 2, "the away machine's rows left Home");
    assert!(kept.iter().all(|row| !row.5), "but they can't be opened");
}

/// Review item 2: rows back on a new route stay last known, and still to be
/// read, through another session's change before their re-read.
#[test]
fn rows_back_on_a_new_route_stay_last_known_through_another_change() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    observe_loading(&mut gate);
    let retried = uuid::Uuid::new_v4();
    configure(&mut gate, view(&["alpha"], &["one"], retried), 0);
    let next = configure(&mut gate, view(&["alpha", "beta"], &["one"], retried), 0);
    assert!(
        drawn(&next, "spark").iter().all(|r| !r.5),
        "still last known"
    );
    let key = (gate.contexts.iter())
        .find(|c| c.machine == "spark")
        .unwrap()
        .key
        .clone();
    assert!(gate.unread(&key), "still to be read");
}

/// Review item 3: a read cut short is done again in full: by a change of
/// sessions, by a switch, and back from a drop where a session ended.
#[test]
fn a_read_cut_short_is_done_again_in_full() {
    for cut in ["a change during the read", "a switch", "back from a drop"] {
        let route = uuid::Uuid::new_v4();
        let mut gate = Gate::default();
        configure(&mut gate, view(&["alpha", "beta"], &["one"], route), 0);
        observe_loading(&mut gate);
        let next = match cut {
            "a change during the read" => {
                gate.cycle = true;
                view(&["alpha", "beta"], &["one", "two"], route)
            }
            "a switch" => {
                gate.cycle = true;
                gate.detach();
                view(&["alpha", "beta"], &["one"], route)
            }
            _ => {
                gate.pause();
                gate.pushed = true;
                view(&["alpha"], &["one"], route)
            }
        };
        configure(&mut gate, next, 0);
        assert!(
            gate.due.is_some_and(|due| due <= Instant::now()),
            "{cut}: no read now"
        );
        assert!(!gate.partial, "{cut}: the read covers only new sessions");
    }
}

/// Review item 4: a slot is kept only for the same machine and workspace.
#[test]
fn a_slot_is_kept_only_for_the_same_machine_and_workspace() {
    let route = uuid::Uuid::new_v4();
    let mut gate = Gate::default();
    configure(&mut gate, view(&["alpha"], &["one"], route), 0);
    observe_loading(&mut gate);
    // The same live session under another workspace name.
    let renamed: Vec<Context> = view(&["alpha"], &["one"], route)
        .into_iter()
        .map(|c| {
            if c.machine == "spark" {
                Context {
                    workspace: Some("renamed".into()),
                    ..c
                }
            } else {
                c
            }
        })
        .collect();
    let shown = configure(&mut gate, renamed, 0);
    assert!(
        drawn(&shown, "spark").is_empty(),
        "the old workspace's rows stay"
    );
    let key = (gate.contexts.iter())
        .find(|c| c.machine == "spark")
        .unwrap()
        .key
        .clone();
    assert!(gate.unread(&key));

    // Two machines that report one daemon identity keep their own rows.
    let twins = |order: [&str; 2]| -> Vec<Context> {
        order
            .iter()
            .flat_map(|machine| {
                contexts(
                    &catalog("spark", &["one"]),
                    machine,
                    machine,
                    Some(route),
                    true,
                    32,
                )
            })
            .collect()
    };
    let mut gate = Gate::default();
    configure(&mut gate, twins(["spark", "mini"]), 0);
    observe_loading(&mut gate);
    let before = gate.publication();
    let after = configure(&mut gate, twins(["mini", "spark"]), 0);
    assert_eq!(rebuilt(&before, &after, "spark"), 0);
    assert_eq!(rebuilt(&before, &after, "mini"), 0);
}

/// Review round 2: a machine that is not retried, because of a failure only
/// the user can fix or because the user disconnected it, loses its rows on
/// Home; the other machine's rows are not redrawn.
#[test]
fn a_machine_that_is_not_retried_loses_its_rows_on_home() {
    for disconnected in [false, true] {
        let (mut local, _events) = window(false);
        local.foreground = false;
        let route = uuid::Uuid::new_v4();
        let mut gate = Gate::default();
        configure(&mut gate, view(&["alpha"], &["one", "two"], route), 1);
        observe_loading(&mut gate);
        gate.catalog = (gate.contexts.iter())
            .filter(|c| c.machine == "local")
            .cloned()
            .collect();
        gate.catalog_total = 1;
        let before = gate.publication();
        local.agents = gate;
        local.state.home_agents = Some(before.clone());
        local.background_fleet.away_for_test(
            "spark",
            "Spark",
            route,
            catalog("spark", &["one", "two"]),
        );
        local
            .background_fleet
            .give_up_for_test("spark", route, disconnected);
        local.agent_tick().unwrap();
        let shown = local.state.home_agents.clone().unwrap();
        assert!(
            drawn(&shown, "spark").is_empty(),
            "disconnected {disconnected}: the rows of a machine not retried stay"
        );
        assert_eq!(
            rebuilt(&before, &shown, "local"),
            0,
            "disconnected {disconnected}"
        );
    }
}
