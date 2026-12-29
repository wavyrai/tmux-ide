#![allow(clippy::unwrap_used)]
use super::fixtures::*;
use super::*;
use serde_json::json;

fn fleet(text: &str) -> PushedFleet {
    let value: serde_json::Value = serde_json::from_str(text).unwrap();
    serde_json::from_value::<WireFleet>(value["catalog"].clone())
        .unwrap()
        .validated()
        .unwrap()
        .unwrap()
}
fn favicon(data: &str) -> super::super::Favicon {
    super::super::Favicon {
        mime: "image/png".into(),
        data: data.into(),
    }
}

#[test]
fn the_grant_is_what_was_asked_and_named() {
    assert_eq!(PushGrant::CATALOG_LANE.query(), "catalog,agents");
    assert_eq!(PushGrant::MACHINES.query(), "machines");
    assert_eq!(
        PushGrant::parse("catalog, agents,future"),
        PushGrant {
            catalog: true,
            agents: true,
            machines: false
        }
    );
    let response = |value: Option<&str>| {
        let mut builder = tungstenite::http::Response::builder();
        if let Some(value) = value {
            builder = builder.header(HEADER, value);
        }
        builder.body(()).unwrap()
    };
    // An older daemon sends no header: nothing is granted.
    assert_eq!(
        PushGrant::CATALOG_LANE.granted(&response(None)),
        PushGrant::default()
    );
    // Only what this socket asked for counts.
    assert_eq!(
        PushGrant::CATALOG_LANE.granted(&response(Some("catalog,agents,machines"))),
        PushGrant::CATALOG_LANE
    );
    assert_eq!(
        PushGrant::MACHINES.granted(&response(Some("catalog"))),
        PushGrant::default()
    );
    // A daemon that grants part of the ask grants only that part.
    assert_eq!(
        PushGrant::CATALOG_LANE.granted(&response(Some("agents,machines"))),
        PushGrant {
            catalog: false,
            agents: true,
            machines: false
        }
    );
    assert_eq!(
        PushGrant::CATALOG_LANE.granted(&response(Some("catalog"))),
        PushGrant {
            catalog: true,
            agents: false,
            machines: false
        }
    );
    assert_eq!(
        PushGrant::parse(&"catalog,".repeat(40)),
        PushGrant::default()
    );
}

#[test]
fn the_fixture_catalog_maps_to_todays_catalog_rows() {
    let pushed = fleet(FLEET_CATALOG);
    assert_eq!(pushed.servers.len(), 2);
    assert!(matches!(
        &pushed.servers[1],
        ServerRegistration::Offline { label, .. } if label == "Work"
    ));
    let (scope, rows) = &pushed.sessions[0];
    assert_eq!(
        scope.server_id,
        "tmux-server.0123456789abcdef0123456789abcdef"
    );
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].0.window_count, Some(2));
    assert_eq!(rows[0].0.largest_window_pane_count, Some(2));
    assert_eq!(rows[0].1.as_deref(), Some("9f86d081884c7d65"));
    assert_eq!(rows[1].0.workspace_name, None);
    assert_eq!(rows[1].1, None);
}

#[test]
fn a_pushed_catalog_is_held_to_a_reads_rules() {
    let bad = [
        // A session group for a server that is not online.
        frame(FLEET_CATALOG, |v| {
            v["catalog"]["sessions"][0]["server"]["serverId"] =
                json!("tmux-server.fedcba9876543210fedcba9876543210");
        }),
        // The same server's sessions twice.
        frame(FLEET_CATALOG, |v| {
            let group = v["catalog"]["sessions"][0].clone();
            v["catalog"]["sessions"].as_array_mut().unwrap().push(group);
        }),
    ];
    for text in bad {
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        let parsed = serde_json::from_value::<WireFleet>(value["catalog"].clone())
            .map_err(|_| Error::ResourceFormat)
            .and_then(WireFleet::validated);
        assert!(parsed.is_err(), "{text}");
    }
}

#[test]
fn the_digest_is_the_daemons() {
    // sha256("image/png\0AAAA"), its first 16 hex digits.
    use sha2::{Digest, Sha256};
    let full: String = Sha256::digest(b"image/png\0AAAA")
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(digest_of(&favicon("AAAA")), full[..16]);
}

#[test]
fn a_known_digest_reads_nothing_and_a_new_one_reads_its_server_once() {
    let known = favicon("AAAA");
    let digest = digest_of(&known);
    let catalog = |digest: &str| {
        fleet(&frame(FLEET_CATALOG, |v| {
            v["catalog"]["sessions"][0]["sessions"][0]["faviconDigest"] = json!(digest);
        }))
    };
    let mut cache = Favicons::default();
    let mut reads = 0;
    let read = |reads: &mut u32| {
        *reads += 1;
        let pushed = catalog(&digest);
        let mut rows: Vec<Session> = pushed.sessions[0].1.iter().map(|r| r.0.clone()).collect();
        rows[0].favicon = Some(known.clone());
        Ok(rows)
    };
    let (_, groups) = cache
        .resolve(catalog(&digest), |_| read(&mut reads))
        .unwrap();
    assert_eq!(reads, 1, "a new digest reads its server");
    assert_eq!(groups[0].sessions[0].favicon.as_ref(), Some(&known));
    assert_eq!(groups[0].sessions[1].favicon, None);
    let (_, groups) = cache
        .resolve(catalog(&digest), |_| read(&mut reads))
        .unwrap();
    assert_eq!(reads, 1, "a known digest reads nothing");
    assert_eq!(groups[0].sessions[0].favicon.as_ref(), Some(&known));
    // A digest the read cannot match is remembered as none, not read again.
    let (_, groups) = cache
        .resolve(catalog("0123456789abcdef"), |_| read(&mut reads))
        .unwrap();
    assert_eq!(reads, 2);
    assert_eq!(groups[0].sessions[0].favicon, None);
    cache
        .resolve(catalog("0123456789abcdef"), |_| read(&mut reads))
        .unwrap();
    assert_eq!(reads, 2);
    // A failed read fails the catalog: the lane reads it all instead.
    assert!(
        Favicons::default()
            .resolve(catalog(&digest), |_| Err(Error::ResourceFormat))
            .is_err()
    );
}

#[test]
fn the_fixture_agents_map_to_todays_observation() {
    let value: serde_json::Value = serde_json::from_str(AGENTS_CHANGED).unwrap();
    let scope: ServerScope = serde_json::from_value(value["server"].clone()).unwrap();
    let observation = super::super::agent_observation::pushed_observation(
        value["observation"].clone(),
        &scope,
        value["liveSessionId"].as_str().unwrap(),
        value["workspaceName"].as_str().unwrap(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(observation.project_name, "tmux-ide");
    assert_eq!(observation.agents.len(), 2);
    let claude = &observation.agents[0];
    assert_eq!(claude.pane_id.as_deref(), Some("pane.agent-1"));
    assert_eq!(
        claude.window_id.as_deref(),
        Some("terminal-window.0123456789abcdef0123")
    );
    assert!(claude.native_identity.is_some() && claude.interaction_endpoint.is_some());
    assert!(observation.agents[1].pane_id.is_none() && observation.agents[1].attention);
    let null: serde_json::Value = serde_json::from_str(AGENTS_CHANGED_NULL).unwrap();
    assert_eq!(
        super::super::agent_observation::pushed_observation(
            null["observation"].clone(),
            &scope,
            null["liveSessionId"].as_str().unwrap(),
            null["workspaceName"].as_str().unwrap(),
        )
        .unwrap(),
        None
    );
    // As in a read: an endpoint for another server or workspace, and two
    // agents in one pane, are refused.
    let refused: [fn(&mut serde_json::Value); 3] = [
        |o| {
            o["agents"][0]["interactionEndpoint"]["serverScope"]["generation"] =
                json!("00000000-0000-4000-8000-000000000000");
        },
        |o| o["agents"][0]["interactionEndpoint"]["workspaceName"] = json!("another"),
        |o| {
            let mut twin = o["agents"][0].clone();
            twin["id"] = json!("agent.twin");
            o["agents"].as_array_mut().unwrap().push(twin);
        },
    ];
    for edit in refused {
        let mut other = value["observation"].clone();
        edit(&mut other);
        assert!(
            super::super::agent_observation::pushed_observation(
                other.clone(),
                &scope,
                value["liveSessionId"].as_str().unwrap(),
                value["workspaceName"].as_str().unwrap(),
            )
            .is_err(),
            "{other}"
        );
    }
}

/// #1190: what a pushed catalog leaves out, and when the lane reads instead.
#[test]
fn a_row_of_a_later_daemon_is_left_out_of_a_pushed_catalog() {
    let read = |edit: &dyn Fn(&mut serde_json::Value)| {
        let value: serde_json::Value = serde_json::from_str(&frame(FLEET_CATALOG, |v| {
            edit(&mut v["catalog"]);
        }))
        .unwrap();
        serde_json::from_value::<WireFleet>(value["catalog"].clone())
            .unwrap()
            .validated()
            .unwrap()
    };
    let today = read(&|_| {}).unwrap();
    let extra = read(&|catalog| *catalog = crate::from_the_future::with_extra_fields(catalog));
    assert_eq!(extra.unwrap(), today);
    for (key, value) in [
        ("faviconDigest", json!("9F86D081884C7D65")),
        ("largestWindowPaneCount", json!(9)),
        ("paneCount", json!("many")),
    ] {
        let fleet = read(&|catalog| catalog["sessions"][0]["sessions"][0][key] = value.clone());
        assert_eq!(
            fleet.unwrap().sessions[0].1,
            today.sessions[0].1[1..],
            "{key}"
        );
    }
    // A server whose row is left out takes its sessions along.
    let fleet = read(&|catalog| catalog["servers"][0]["state"] = json!("later")).unwrap();
    assert_eq!((fleet.servers.len(), fleet.sessions.len()), (1, 0));
    // None of one server's sessions reads: the lane reads them instead.
    let none = read(&|catalog| {
        for row in catalog["sessions"][0]["sessions"].as_array_mut().unwrap() {
            row["paneCount"] = json!("many");
        }
    });
    assert_eq!(none, None);
}
