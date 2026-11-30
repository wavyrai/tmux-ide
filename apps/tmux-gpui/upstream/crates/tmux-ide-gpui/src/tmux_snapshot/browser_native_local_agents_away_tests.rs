#![allow(clippy::unwrap_used)]
//! Card #885: a new session is the only one read, and an away machine keeps
//! its rows as last known. These use the fix's own fields (`reconnecting`,
//! `partial`, `unread`), so they can't build on v2.9.28; their proof is the
//! mutants on the card.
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
