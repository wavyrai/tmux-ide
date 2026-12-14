#![allow(clippy::unwrap_used)]
use super::*;
use crate::{
    tmux_delivery::{Store, decode_compact},
    tmux_native_session::{CommittedIdentity, CommittedPane},
};
use serde_json::{Value, json, value::to_raw_value};
use std::sync::Arc;
const GENERATION: &str = "e01ce8ee-74d8-40d0-9a59-a096050a6ade";

fn frames() -> Vec<Value> {
    serde_json::from_str::<Value>(include_str!("tests/fixtures.json")).unwrap()["frames"]
        .as_array()
        .unwrap()
        .clone()
}
fn topology(frame: &Value) -> Topology {
    let mut topology =
        Topology::new(GENERATION.into(), vec!["left".into(), "right".into()]).unwrap();
    topology
        .apply_control(&to_raw_value(frame).unwrap())
        .unwrap();
    topology
}
fn sources(width: usize) -> BTreeMap<String, Arc<CommittedPane>> {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../tmux_delivery/tests/vectors.json")).unwrap();
    let mut store = Store::default();
    store
        .apply(
            decode_compact(vectors[0]["wire"].as_str().unwrap().as_bytes()).unwrap(),
            vectors[0]["canonicalHash"].as_str().unwrap(),
        )
        .unwrap();
    let mut snapshot = (**store.snapshot().unwrap()).clone();
    // Geometry variants share immutable rows from a valid TS fixture. Use a compact
    // seed to create actual width-matched rows, rather than fabricating row internals.
    let seed = json!({"k":"terminal-semantic-compact","v":1,"f":"s","r":1,"s":[width,2,
        [[0,[[width," ",1,0,0,0]]],[1,[[width," ",1,0,0,0]]]],[],[0,0,false,"block",false],
        [false,false,false,false,"none","default",false,false,false,false],[],"complete"]});
    // The existing vector contains the exact compact metadata shape; replace only dimensions/grid.
    let mut wire: Value = serde_json::from_str(vectors[0]["wire"].as_str().unwrap()).unwrap();
    wire["s"][0] = json!(width);
    wire["s"][1] = json!(2);
    wire["s"][2] = seed["s"][2].clone();
    wire["s"][3] = json!([]);
    wire["s"][4][0] = json!(0);
    wire["s"][4][1] = json!(0);
    wire["s"][6] = json!([]);
    if let crate::tmux_delivery::Update::Seed {
        snapshot: decoded, ..
    } = decode_compact(wire.to_string().as_bytes()).unwrap()
    {
        snapshot = decoded;
    }
    ["left", "right"]
        .into_iter()
        .map(|pane| {
            (
                pane.into(),
                Arc::new(CommittedPane {
                    snapshot: Some(Arc::new(snapshot.clone())),
                    identity: Arc::new(CommittedIdentity {
                        generation: GENERATION.into(),
                        incarnation: format!("{pane}:1"),
                        delivery_nonce: "f8da3f73-66c3-4621-bf6f-547ee1d5fd1c".into(),
                        canonical_revision: 1,
                        canonical_state_hash: "0000000000000000".into(),
                    }),
                }),
            )
        })
        .collect()
}

#[test]
fn actual_typescript_layout_fixtures_parse_and_links_remain_authoritative() {
    for frame in frames() {
        let state = topology(&frame);
        assert_eq!(state.preferred_pane(), Some("right"));
    }
    let state = topology(&frames()[4]);
    assert_eq!(state.epoch(), Some(1));
    assert_eq!(
        state.links().unwrap().links[0].semantic_window_id,
        "window-a"
    );
}

#[test]
fn resize_skew_retains_only_same_scope_pixels_then_promotes_matching_sources() {
    for order in ["layout", "sources", "sibling"] {
        let mut state = topology(&frames()[0]);
        let mut presentation = Presentation::new("right".into()).unwrap();
        let source = sources(2);
        let first = presentation.update(&state, &source, true).unwrap().unwrap();
        assert!(first.coherent);
        assert_eq!(first.paint.cols, 5);
        let mut next_sources = source;
        if order == "layout" {
            state
                .apply_control(&to_raw_value(&frames()[1]).unwrap())
                .unwrap();
        } else if order == "sources" {
            next_sources = sources(3);
        } else {
            next_sources.insert("left".into(), sources(3).remove("left").unwrap());
        }
        let retained = presentation
            .update(&state, &next_sources, true)
            .unwrap()
            .unwrap();
        assert!(!retained.coherent);
        assert!(Arc::ptr_eq(&first.paint, &retained.paint));
        state
            .apply_control(&to_raw_value(&frames()[1]).unwrap())
            .unwrap();
        let final_frame = presentation
            .update(&state, &sources(3), true)
            .unwrap()
            .unwrap();
        assert!(final_frame.coherent);
        assert_eq!(final_frame.paint.cols, 7);
        assert_eq!(final_frame.paint.copy_region.left, 4);
    }
}

#[test]
fn status_rows_copy_modes_and_wrap_metadata_match_native_regions() {
    for (index, top) in [(2, 1), (3, 0)] {
        let state = topology(&frames()[index]);
        let source = sources(2);
        let mut presentation = Presentation::new("right".into()).unwrap();
        let frame = presentation.update(&state, &source, true).unwrap().unwrap();
        assert_eq!(frame.paint.copy_region.top, top);
        assert_eq!(frame.paint.copy_region.height, 2);
        assert_eq!(
            frame.paint.copy_region.wrapped,
            source["right"]
                .snapshot
                .as_ref()
                .unwrap()
                .grid
                .iter()
                .map(|row| row.wrapped())
                .collect::<Vec<_>>()
        );
        assert_eq!(frame.paint.mode_keys, Some(ModeKeys::Vi));
        assert_eq!(frame.paint.cursor.y, top);
        assert!(Arc::ptr_eq(
            &frame.paint.regions[1].source,
            &source["right"]
        ));
    }
}

#[test]
fn pane_switch_missing_tombstone_and_new_incarnation_never_reuse_stale_pixels() {
    let state = topology(&frames()[0]);
    let source = sources(2);
    let mut original = Presentation::new("right".into()).unwrap();
    original.update(&state, &source, true).unwrap();
    let mut switched = Presentation::new("left".into()).unwrap();
    assert!(
        switched
            .update(&state, &sources(3), true)
            .unwrap()
            .is_none()
    );
    let mut tombstone = source.clone();
    tombstone.insert(
        "right".into(),
        Arc::new(CommittedPane {
            snapshot: None,
            identity: Arc::clone(&source["right"].identity),
        }),
    );
    assert!(original.update(&state, &tombstone, true).unwrap().is_none());
    assert!(
        original
            .update(&state, &sources(3), true)
            .unwrap()
            .is_none()
    );
    original.update(&state, &source, true).unwrap();
    let mut changed = sources(3);
    let old = &changed["right"];
    changed.insert(
        "right".into(),
        Arc::new(CommittedPane {
            snapshot: old.snapshot.clone(),
            identity: Arc::new(CommittedIdentity {
                generation: GENERATION.into(),
                incarnation: "right:2".into(),
                delivery_nonce: old.identity.delivery_nonce.clone(),
                canonical_revision: 2,
                canonical_state_hash: old.identity.canonical_state_hash.clone(),
            }),
        }),
    );
    assert!(original.update(&state, &changed, true).unwrap().is_none());
}

#[test]
fn stale_generation_and_invalid_geometry_clear_cache() {
    let state = topology(&frames()[0]);
    let mut source = sources(2);
    let old = &source["right"];
    source.insert(
        "right".into(),
        Arc::new(CommittedPane {
            snapshot: old.snapshot.clone(),
            identity: Arc::new(CommittedIdentity {
                generation: "another-generation".into(),
                incarnation: old.identity.incarnation.clone(),
                delivery_nonce: old.identity.delivery_nonce.clone(),
                canonical_revision: 1,
                canonical_state_hash: old.identity.canonical_state_hash.clone(),
            }),
        }),
    );
    let mut presentation = Presentation::new("right".into()).unwrap();
    assert!(matches!(
        presentation.update(&state, &source, true),
        Err(Error::Identity)
    ));
    let mut frame = frames()[0].clone();
    frame["panes"][1]["left"] = json!(1);
    assert!(matches!(
        presentation.update(&topology(&frame), &sources(2), true),
        Err(Error::Bounds)
    ));
}

#[test]
fn malformed_topology_and_revisions_retire_without_partial_replacement() {
    for mutation in [
        "epoch",
        "link-revision",
        "link-identity",
        "duplicate-pane",
        "current",
        "extra",
    ] {
        let mut state = topology(&frames()[4]);
        let mut next = frames()[4].clone();
        next["topologyEpoch"] = json!(2);
        match mutation {
            "epoch" => next["topologyEpoch"] = json!(1),
            "link-revision" => next["windowLinks"]["linkRevision"] = json!(0),
            "link-identity" => next["windowLinks"]["links"][0]["displayIndex"] = json!(1),
            "duplicate-pane" => next["layouts"][0]["panes"][1]["pane"] = json!("left"),
            "current" => next["layouts"][0]["currentWindow"] = json!(false),
            _ => next["unknown"] = json!(true),
        }
        assert!(
            state.apply_control(&to_raw_value(&next).unwrap()).is_err(),
            "{mutation}"
        );
        assert!(state.layouts().is_empty());
        assert!(state.links().is_none());
    }
}

#[test]
fn advisory_membership_change_waits_for_atomic_authority_without_disconnect() {
    let mut state = topology(&frames()[4]);
    let mut presentation = Presentation::new("right".into()).unwrap();
    assert!(
        presentation
            .update(&state, &sources(2), true)
            .unwrap()
            .unwrap()
            .coherent
    );
    let mut advisory = frames()[0].clone();
    advisory["panes"].as_array_mut().unwrap().remove(0);
    state
        .apply_control(&to_raw_value(&advisory).unwrap())
        .unwrap();
    assert!(state.awaiting_authority());
    assert_eq!(state.layouts()["window-a"].panes.len(), 2);
    assert!(
        !presentation
            .update(&state, &sources(2), true)
            .unwrap()
            .unwrap()
            .coherent
    );
    let mut next = frames()[4].clone();
    next["topologyEpoch"] = json!(2);
    next["layouts"] = json!([advisory]);
    state.apply_control(&to_raw_value(&next).unwrap()).unwrap();
    assert!(!state.awaiting_authority());
    let final_frame = presentation
        .update(&state, &sources(2), true)
        .unwrap()
        .unwrap();
    assert!(final_frame.coherent);
    assert_eq!(final_frame.paint.regions.len(), 1);
    // A late old advisory cannot resurrect the removed pane or change link authority.
    state
        .apply_control(&to_raw_value(&frames()[0]).unwrap())
        .unwrap();
    assert_eq!(state.layouts()["window-a"].panes.len(), 1);
    assert_eq!(state.epoch(), Some(2));
    assert!(state.awaiting_authority());
}

#[test]
fn actual_daemon_split_close_layouts_validate_under_fresh_capability_scopes() {
    let fixture: Value = serde_json::from_str(include_str!("tests/live-layouts.json")).unwrap();
    for capture in fixture["frames"].as_array().unwrap() {
        let frame = &capture["frame"];
        let panes = frame["layouts"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|layout| layout["panes"].as_array().unwrap())
            .map(|pane| pane["pane"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(panes.len() as u64, capture["issuedPanes"].as_u64().unwrap());
        let mut state = Topology::new(GENERATION.into(), panes).unwrap();
        state.apply_control(&to_raw_value(frame).unwrap()).unwrap();
        assert!(state.preferred_pane().is_some());
        assert!(state.links().is_some());
    }
}

#[test]
fn browser_icons_update_without_changing_pane_geometry() {
    let mut frame = frames()
        .into_iter()
        .find(|frame| frame["type"] == "layout-snapshot")
        .unwrap();
    let icon = "ff00807f".repeat(256);
    frame["layouts"][0]["panes"][0]["browserIcon"] = json!(icon);
    let mut state = topology(&frame);
    let original = state.layouts()["window-a"].panes[0].clone();
    assert_eq!(original.browser_icon.as_deref(), Some(icon.as_str()));
    frame["topologyEpoch"] = json!(frame["topologyEpoch"].as_u64().unwrap() + 1);
    frame["layouts"][0]["panes"][0]["browserIcon"] = json!("");
    state.apply_control(&to_raw_value(&frame).unwrap()).unwrap();
    let next = &state.layouts()["window-a"].panes[0];
    assert_eq!(next.browser_icon.as_deref(), Some(""));
    assert_eq!(
        (next.left, next.top, next.width, next.height),
        (original.left, original.top, original.width, original.height)
    );
    frame["topologyEpoch"] = json!(frame["topologyEpoch"].as_u64().unwrap() + 1);
    frame["layouts"][0]["panes"][0]["browserIcon"] = json!("https://site/favicon");
    assert!(state.apply_control(&to_raw_value(&frame).unwrap()).is_err());
}

/// A pane split into the session from outside the app appears in the layout
/// before this stream's lease covers it. That is a topology change the app
/// re-leases for, not an identity fault (the 2.9.16 known issue).
#[test]
fn a_layout_pane_outside_the_lease_is_unissued_not_an_identity_fault() {
    let mut state = Topology::new(GENERATION.into(), vec!["left".into()]).unwrap();
    state
        .apply_control(&to_raw_value(&frames()[0]).unwrap())
        .unwrap();
    let mut presentation = Presentation::new("left".into()).unwrap();
    assert!(matches!(
        presentation.update(&state, &sources(2), true),
        Err(Error::Unissued)
    ));
    // A foreign stream generation stays an identity fault:
    // `stale_generation_and_invalid_geometry_clear_cache`.
}

/// Review #720 item 1: a pane listed twice, or a pane with no id, is still an
/// identity fault, never a pane-set change to re-lease for. Wire validation
/// rejects both on arrival; these pin the presentation's own check.
#[test]
fn a_duplicate_or_missing_pane_id_stays_an_identity_fault() {
    for (label, pane) in [("duplicate", Some("left".to_owned())), ("missing", None)] {
        let mut state = topology(&frames()[0]);
        let layout = state.layouts.values_mut().next().unwrap();
        layout.panes[1].pane = pane;
        let mut presentation = Presentation::new("left".into()).unwrap();
        assert!(
            matches!(
                presentation.update(&state, &sources(2), true),
                Err(Error::Identity)
            ),
            "{label} pane id"
        );
    }
}

/// #756: a reader pane carries its file name only. A name that could be a
/// path, carries C0 or C1 control characters, is too long, or a badge with
/// unknown fields is dropped, and the layout stands (review round 1, item 2).
#[test]
fn reader_badges_carry_a_bounded_file_name() {
    let mut frame = frames()
        .into_iter()
        .find(|frame| frame["type"] == "layout-snapshot")
        .unwrap();
    frame["layouts"][0]["panes"][0]["reader"] = json!({"name": "release-notes.md"});
    let mut state = topology(&frame);
    let pane = &state.layouts()["window-a"].panes[0];
    assert_eq!(
        pane.reader.as_ref().map(|r| r.name.as_str()),
        Some("release-notes.md")
    );
    for bad in [
        json!({"name": ""}),
        json!({"name": "docs/x.md"}),
        json!({"name": "a\nb.md"}),
        json!({"name": "a\u{85}b.md"}),
        json!({"name": "a\u{9f}b.md"}),
        json!({"name": "x.md", "path": "/etc/x.md"}),
        json!({"name": "x".repeat(256)}),
        json!("x.md"),
    ] {
        frame["topologyEpoch"] = json!(frame["topologyEpoch"].as_u64().unwrap() + 1);
        frame["layouts"][0]["panes"][0]["reader"] = bad.clone();
        state
            .apply_control(&to_raw_value(&frame).unwrap())
            .unwrap_or_else(|error| panic!("{bad}: {error}"));
        assert!(
            state.layouts()["window-a"].panes[0].reader.is_none(),
            "{bad}"
        );
    }
}

/// #718: with capability 123 each layout pane says what kind of browser runs
/// there: "native" (header controls), "plain" (none), or null (not a
/// browser). A value this app does not know reads as no kind, and the layout
/// still stands.
#[test]
fn layout_panes_carry_the_browser_kind() {
    let mut frame = frames()
        .into_iter()
        .find(|frame| frame["type"] == "layout-snapshot")
        .unwrap();
    frame["layouts"][0]["panes"][0]["browserKind"] = json!("plain");
    let mut state = topology(&frame);
    assert_eq!(
        state.layouts()["window-a"].panes[0].browser_kind,
        Some(BrowserKind::Plain)
    );
    for (value, kind) in [
        (json!("native"), Some(BrowserKind::Native)),
        (json!(null), None),
        (json!("fancy"), None),
        (json!(7), None),
        (json!({"kind": "plain"}), None),
    ] {
        frame["topologyEpoch"] = json!(frame["topologyEpoch"].as_u64().unwrap() + 1);
        frame["layouts"][0]["panes"][0]["browserKind"] = value.clone();
        state
            .apply_control(&to_raw_value(&frame).unwrap())
            .unwrap_or_else(|error| panic!("{value}: {error}"));
        assert_eq!(
            state.layouts()["window-a"].panes[0].browser_kind,
            kind,
            "{value}"
        );
    }
}

/// #895: with capability 125 a chat pane's layout entry names its chat and
/// agent. A badge this app can't read (a bad chat id, an agent it does not
/// know, unknown fields, the wrong type) reads as no badge, so the pane shows
/// as a terminal, and the layout still stands.
#[test]
fn chat_badges_name_the_chat_or_read_as_none() {
    let mut frame = frames()
        .into_iter()
        .find(|frame| frame["type"] == "layout-snapshot")
        .unwrap();
    frame["layouts"][0]["panes"][0]["chat"] =
        json!({"chatId": "chat_AbCdEf012345", "harness": "claude-code"});
    let mut state = topology(&frame);
    let badge = state.layouts()["window-a"].panes[0].chat.clone().unwrap();
    assert_eq!(badge.chat_id.as_str(), "chat_AbCdEf012345");
    assert_eq!(badge.harness, crate::tmux_daemon::ChatHarness::ClaudeCode);
    assert!(state.layouts()["window-a"].panes[1].chat.is_none());
    for (value, read) in [
        (json!({"chatId": "chat_x", "harness": "custom"}), true),
        (json!(null), false),
        (json!({"chatId": "chat_x", "harness": "codex-next"}), false),
        (json!({"chatId": "x", "harness": "claude-code"}), false),
        (
            json!({"chatId": "chat_a b", "harness": "claude-code"}),
            false,
        ),
        (json!({"chatId": "chat_x"}), false),
        (
            json!({"chatId": "chat_x", "harness": "custom", "pid": 4}),
            false,
        ),
        (json!("chat_x"), false),
    ] {
        frame["topologyEpoch"] = json!(frame["topologyEpoch"].as_u64().unwrap() + 1);
        frame["layouts"][0]["panes"][0]["chat"] = value.clone();
        state
            .apply_control(&to_raw_value(&frame).unwrap())
            .unwrap_or_else(|error| panic!("{value}: {error}"));
        assert_eq!(
            state.layouts()["window-a"].panes[0].chat.is_some(),
            read,
            "{value}"
        );
    }
}

/// #806: a window stream's layout shows every window of the session, and a
/// session streamed by window can have more windows than one stream has
/// panes. Up to the 256 window links, the snapshot stands.
#[test]
fn a_layout_snapshot_may_show_more_windows_than_a_stream_has_panes() {
    let snapshot = |count: usize| {
        let mut frame = frames()
            .into_iter()
            .find(|frame| frame["type"] == "layout-snapshot")
            .unwrap();
        let template = frame["layouts"][0].clone();
        let mut layouts = Vec::new();
        let mut links = Vec::new();
        for index in 0..count {
            let mut layout = template.clone();
            layout["semanticWindowId"] = json!(format!("window-{index}"));
            layout["currentWindow"] = json!(index == 0);
            layout["panes"][0]["pane"] = json!(format!("left-{index}"));
            layout["panes"][1]["pane"] = json!(format!("right-{index}"));
            layouts.push(layout);
            links.push(json!({
                "linkId": format!("window-link.{index:0>32}"),
                "semanticWindowId": format!("window-{index}"),
                "displayIndex": index,
            }));
        }
        frame["layouts"] = json!(layouts);
        frame["windowLinks"]["activeLinkId"] = json!(format!("window-link.{:0>32}", 0));
        frame["windowLinks"]["links"] = json!(links);
        let mut state =
            Topology::new(GENERATION.into(), vec!["left-0".into(), "right-0".into()]).unwrap();
        state.apply_control(&to_raw_value(&frame).unwrap())
    };
    assert!(snapshot(30).is_ok());
    assert!(snapshot(256).is_ok());
    assert!(matches!(
        snapshot(257),
        Err(Error::Bounds | Error::Identity)
    ));
}
