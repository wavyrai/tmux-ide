#![allow(clippy::unwrap_used)]
//! #978: an issue names the bases a dropped 126 stream left, only to the same
//! daemon instance.
use super::*;
use crate::tmux_controller::resume::{Base, hold};
use crate::tmux_delivery::{Update, decode_compact, hash_snapshot};
use std::sync::Arc;

const WORKSPACE: &str = "workspace.issue.resume";

fn body(generation: &str, versions: &[u32]) -> serde_json::Value {
    let selection = TerminalSelection {
        workspace_name: WORKSPACE.into(),
        live_session_id: "live-session.0123456789abcdef0123".into(),
        selected_pane: "pane.first".into(),
        visible_panes: vec!["pane.first".into()],
        mode: ViewerMode::Interactive,
        window: None,
    };
    let body = issue_body(
        "request",
        generation,
        &selection,
        versions,
        Some("2.9.31"),
        false,
    );
    serde_json::from_str(&body.unwrap()).unwrap()
}

#[test]
fn an_issue_names_held_bases_only_to_the_daemon_instance_that_holds_them() {
    let vectors: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../tmux_delivery/tests/vectors.json")).unwrap();
    let wire = vectors[0]["wire"].as_str().unwrap().as_bytes();
    let Update::Seed { snapshot, .. } = decode_compact(wire).unwrap() else {
        panic!("vector 0 is a seed");
    };
    let snapshot = Arc::new(snapshot);
    let hash = hash_snapshot(&snapshot);
    let base = Base {
        delivery_nonce: "nonce.old".into(),
        incarnation: "pane:1".into(),
        revision: 4,
        hash: hash.clone(),
        snapshot,
    };
    hold(
        "generation.held",
        WORKSPACE,
        [("pane.first".into(), base)].into(),
        None,
    );
    let many = issue_versions(true, true, true, true, Some("2.9.31"));
    let many = with_many_pane(many, true);
    assert_eq!(
        body("generation.held", &many)["stream"]["manyPane"]["resume"],
        serde_json::json!([{"pane":"pane.first","deliveryNonce":"nonce.old",
            "incarnation":"pane:1","revision":4,"hash":hash}])
    );
    // Another daemon instance: no cursor; a stream without 126: no manyPane.
    assert!(
        body("generation.other", &many)["stream"]["manyPane"]
            .get("resume")
            .is_none()
    );
    let without = with_many_pane(
        issue_versions(true, true, true, true, Some("2.9.31")),
        false,
    );
    assert!(
        body("generation.held", &without)["stream"]
            .get("manyPane")
            .is_none()
    );
}
