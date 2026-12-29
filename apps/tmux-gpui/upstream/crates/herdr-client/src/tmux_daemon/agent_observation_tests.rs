#![allow(clippy::unwrap_used)]
use super::*;
use serde_json::{Value, json};
fn scope() -> ServerScope {
    ServerScope {
        server_id: format!("tmux-server.{}", "a".repeat(32)),
        generation: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
    }
}
fn fixture() -> Value {
    json!({"version":1,"server":scope(),"resource":{
    "project":{"name":"Fixture"},"workspace":{"sidebar":{"agents":[{
        "id":"agent.one","name":"Build","harness":"codex","activity":"running","paneId":"pane.one","attention":true,
        "team":{"id":"team.abcdefghijklmnop","name":"Builders","source":"manual"}
    }]}},"terminalInventory":{"activeResourceId":"pane.one","resources":[{
        "id":"pane.one","title":"Build","kind":"agent","active":true,
        "attachability":{"status":"available","semanticPaneId":"pane.one"},
        "nativeIdentity":{"serverEpoch":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","paneBirthId":"18446744073709551615"},
        "interactionEndpoint":{"kind":"pane","environmentId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","serverScope":scope(),
            "paneLifetimeId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","workspaceName":"docs/site","semanticPaneId":"pane.one"},
        "windowResourceId":format!("terminal-window.{}","b".repeat(20))
    }]}}})
}
fn decode(value: Value) -> Result<AgentObservation, Error> {
    parse(
        value.to_string().as_bytes(),
        &scope(),
        &format!("live-session.{}", "a".repeat(20)),
        "docs/site",
    )
}
#[test]
fn scoped_observation_preserves_activity_and_current_identity() {
    let result = decode(fixture()).unwrap();
    assert_eq!(result.project_name, "Fixture");
    assert_eq!(result.agents.len(), 1);
    let row = &result.agents[0];
    assert_eq!(row.activity, AgentActivity::Running);
    assert!(row.attention);
    assert_eq!(row.pane_id.as_deref(), Some("pane.one"));
    assert_eq!(
        row.native_identity.as_ref().unwrap().pane_birth_id,
        "18446744073709551615"
    );
    assert_eq!(
        row.interaction_endpoint.as_ref().unwrap().server_scope,
        scope()
    );
    assert_eq!(row.team.as_ref().unwrap().name, "Builders");
}
#[test]
fn unavailable_and_unattached_agents_do_not_gain_identity() {
    let mut value = fixture();
    let resource = &mut value["resource"]["terminalInventory"]["resources"][0];
    resource["attachability"] = json!({"status":"unavailable","reason":"missing-semantic-stamp"});
    resource.as_object_mut().unwrap().remove("windowResourceId");
    let row = decode(value).unwrap().agents.remove(0);
    assert!(row.native_identity.is_none());
    assert!(row.interaction_endpoint.is_none());
    let mut value = fixture();
    value["resource"]["workspace"]["sidebar"]["agents"][0]["paneId"] = Value::Null;
    let row = decode(value).unwrap().agents.remove(0);
    assert!(row.pane_id.is_none());
    assert!(row.native_identity.is_none());
}
#[test]
fn rejects_cross_scope_duplicate_and_inconsistent_bindings() {
    for case in 0..11 {
        let mut value = fixture();
        match case {
            0 => value["server"]["generation"] = json!(uuid::Uuid::new_v4().to_string()),
            1 => value["resource"]["terminalInventory"]["resources"][0]["kind"] = json!("terminal"),
            2 => {
                value["resource"]["terminalInventory"]["resources"][0]["attachability"]["semanticPaneId"] =
                    json!("pane.other")
            }
            3 => {
                value["resource"]["terminalInventory"]["resources"][0]["interactionEndpoint"]["serverScope"]
                    ["generation"] = json!(uuid::Uuid::new_v4().to_string())
            }
            4 => {
                value["resource"]["terminalInventory"]["resources"][0]["interactionEndpoint"]["semanticPaneId"] =
                    json!("pane.other")
            }
            5 => {
                value["resource"]["terminalInventory"]["resources"][0]["interactionEndpoint"]["workspaceName"] =
                    json!("different")
            }
            6 => value["resource"]["terminalInventory"]["activeResourceId"] = Value::Null,
            7 => {
                let row = value["resource"]["terminalInventory"]["resources"][0].clone();
                value["resource"]["terminalInventory"]["resources"]
                    .as_array_mut()
                    .unwrap()
                    .push(row);
            }
            8 => {
                let mut row = value["resource"]["workspace"]["sidebar"]["agents"][0].clone();
                row["id"] = json!("agent.two");
                value["resource"]["workspace"]["sidebar"]["agents"]
                    .as_array_mut()
                    .unwrap()
                    .push(row);
            }
            9 => {
                value["resource"]["workspace"]["sidebar"]["agents"][0]["paneId"] = json!("missing")
            }
            _ => {
                value["resource"]["workspace"]["sidebar"]["agents"][0]["team"]["name"] =
                    json!(" bad\nteam")
            }
        }
        assert!(decode(value).is_err(), "case {case}");
    }
}
#[test]
fn rejects_unbounded_or_noncanonical_observations() {
    for birth in ["0", "01", "-1", "18446744073709551616", "1.0"] {
        let mut value = fixture();
        value["resource"]["terminalInventory"]["resources"][0]["nativeIdentity"]["paneBirthId"] =
            json!(birth);
        assert!(decode(value).is_err());
    }
    let mut value = fixture();
    value["resource"]["project"]["name"] = json!("x".repeat(161));
    assert!(decode(value).is_err());
    let mut value = fixture();
    let row = value["resource"]["workspace"]["sidebar"]["agents"][0].clone();
    value["resource"]["workspace"]["sidebar"]["agents"] = json!(vec![row; 65]);
    assert!(decode(value).is_err());
    assert!(parse(&vec![b' '; 1024 * 1024 + 1], &scope(), "live", "workspace").is_err());
}

#[test]
fn agent_target_requires_exact_observed_lifetime_but_not_display_labels() {
    let expected = decode(fixture()).unwrap().agents.remove(0);
    let mut renamed = expected.clone();
    renamed.name = "Renamed".into();
    renamed.activity = AgentActivity::Idle;
    assert!(same_agent_target(&expected, &renamed));
    for case in 0..5 {
        let mut changed = expected.clone();
        match case {
            0 => changed.id = "other".into(),
            1 => changed.pane_id = Some("pane.other".into()),
            2 => changed.native_identity.as_mut().unwrap().pane_birth_id = "2".into(),
            3 => {
                changed
                    .interaction_endpoint
                    .as_mut()
                    .unwrap()
                    .pane_lifetime_id = uuid::Uuid::new_v4().to_string()
            }
            _ => changed.native_identity = None,
        }
        assert!(!same_agent_target(&expected, &changed));
    }
}

/// Card #896: a chat pane's agent carries its chat facts; a terminal agent,
/// or any agent from a daemon that sends none, carries no chat.
#[test]
fn a_chat_agent_carries_its_status_text_and_a_terminal_agent_none() {
    let row = decode(fixture()).unwrap().agents.remove(0);
    assert_eq!(row.chat, None, "a terminal agent");
    let mut value = fixture();
    value["resource"]["workspace"]["sidebar"]["agents"][0]["chat"] =
        json!({"statusText": "Run pnpm build"});
    let row = decode(value).unwrap().agents.remove(0);
    assert_eq!(
        row.chat,
        Some(ObservedChat {
            status_text: Some("Run pnpm build".into())
        })
    );
    let mut value = fixture();
    value["resource"]["workspace"]["sidebar"]["agents"][0]["chat"] = json!({"statusText": null});
    let row = decode(value).unwrap().agents.remove(0);
    assert_eq!(row.chat, Some(ObservedChat { status_text: None }));
}
/// A missing or mistyped `statusText` makes the agent unreadable, as any other
/// agent field does.
#[test]
fn a_chat_with_a_missing_or_mistyped_field_is_refused() {
    for chat in [json!({}), json!({"statusText": 3}), json!("chat")] {
        let mut value = fixture();
        value["resource"]["workspace"]["sidebar"]["agents"][0]["chat"] = chat.clone();
        assert!(decode(value).is_err(), "{chat}");
    }
}
/// Opening a chat checks the pane's identity, never its words: a chat whose
/// permission title changed between the read and the open still opens.
#[test]
fn a_chats_status_text_is_not_part_of_its_target() {
    let expected = decode(fixture()).unwrap().agents.remove(0);
    let mut blocked = expected.clone();
    blocked.chat = Some(ObservedChat {
        status_text: Some("Run pnpm build".into()),
    });
    assert!(same_agent_target(&expected, &blocked));
}

/// #1190: what a later daemon adds to agents and terminals.
mod later {
    use super::*;
    use crate::from_the_future::{LATER, with_extra_fields, with_today};

    fn pushed(frame: &Value) -> Result<Option<AgentObservation>, Error> {
        let scope: ServerScope = serde_json::from_value(frame["server"].clone()).unwrap();
        let text = |key: &str| frame[key].as_str().unwrap().to_owned();
        let (live, workspace) = (text("liveSessionId"), text("workspaceName"));
        pushed_observation(frame["observation"].clone(), &scope, &live, &workspace)
    }
    /// A pushed agent as a read carries it.
    fn shell(agent: &Value) -> Value {
        let mut value = fixture();
        let row = &mut value["resource"]["workspace"]["sidebar"]["agents"][0];
        for key in ["harness", "activity", "team"] {
            row[key] = agent[key].clone();
        }
        value
    }

    #[test]
    fn an_agent_with_a_later_value_stays_listed_and_can_be_opened() {
        for (adds, frame, today) in with_today("agents") {
            let mut expected = pushed(&today).unwrap().unwrap();
            let later = pushed(&frame).unwrap().unwrap();
            let read = decode(shell(&frame["observation"]["agents"][0])).unwrap();
            let row = &mut expected.agents[0];
            match adds.as_str() {
                "agent type" => row.harness = ObservedHarness::Unknown,
                "activity" => row.activity = AgentActivity::Unknown,
                "team source" => row.team.as_mut().unwrap().source = ObservedTeamSource::Unknown,
                other => panic!("say here how the app reads a later {other}"),
            }
            assert_eq!(later, expected, "{adds}");
            assert_eq!(read.agents[0].harness, expected.agents[0].harness);
            assert_eq!(read.agents[0].activity, expected.agents[0].activity);
            assert_eq!(read.agents[0].team, expected.agents[0].team);
            assert!(read.agents[0].native_identity.is_some());
            assert_eq!(
                pushed(&with_extra_fields(&today)).unwrap(),
                pushed(&today).unwrap()
            );
        }
        assert_eq!(
            decode(with_extra_fields(&fixture())).unwrap(),
            decode(fixture()).unwrap()
        );
    }
    #[test]
    fn an_unreadable_agent_is_left_out_and_the_others_stand() {
        let (_, _, today) = with_today("agents").remove(0);
        let both = pushed(&today).unwrap().unwrap();
        let mut one = today;
        one["observation"]["agents"][0]["name"] = json!(7);
        assert_eq!(pushed(&one).unwrap().unwrap().agents, both.agents[1..]);
        // None reads: the lane reads that session, which then says so.
        one["observation"]["agents"][1]["name"] = json!(7);
        assert_eq!(pushed(&one).unwrap(), None);
        let mut value = fixture();
        value["resource"]["workspace"]["sidebar"]["agents"][0]["name"] = json!(7);
        assert!(decode(value).is_err());
    }
    /// A pane this app can't tell to be attachable is shown, never opened.
    #[test]
    fn a_later_terminal_never_reads_as_one_to_attach_to() {
        let with = |inventory: Value| {
            let mut value = fixture();
            value["resource"]["terminalInventory"] = inventory;
            decode(value).unwrap().agents.remove(0)
        };
        for (adds, mut later, mut today) in with_today("terminals") {
            let proof =
                fixture()["resource"]["terminalInventory"]["resources"][0]["nativeIdentity"]
                    .clone();
            for list in [&mut later, &mut today] {
                list["resources"][0]["nativeIdentity"] = proof.clone();
            }
            let available = today["resources"][0]["attachability"]["status"] == "available";
            let opens = match adds.as_str() {
                "kind" => true,
                "status" | "unavailable reason" => false,
                other => panic!("say here how the app reads a later {other}"),
            };
            assert_eq!(with(today).native_identity.is_some(), available, "{adds}");
            assert_eq!(with(later).native_identity.is_some(), opens, "{adds}");
        }
    }
    /// The proofs of which pane an agent is in are exact: with a field this
    /// app does not know, or in a terminal it can't read, there is none.
    #[test]
    fn an_agent_whose_pane_is_not_proven_is_shown_without_it() {
        for key in ["nativeIdentity", "interactionEndpoint"] {
            let mut value = fixture();
            value["resource"]["terminalInventory"]["resources"][0][key][LATER] = json!(1);
            let row = decode(value).unwrap().agents.remove(0);
            assert_eq!(row.native_identity.is_none(), key == "nativeIdentity");
            assert_eq!(row.interaction_endpoint.is_none(), key != "nativeIdentity");
            let (_, _, mut frame) = with_today("agents").remove(0);
            frame["observation"]["agents"][0][key][LATER] = json!(1);
            let row = pushed(&frame).unwrap().unwrap().agents.remove(0);
            assert_eq!(row.native_identity.is_none(), key == "nativeIdentity");
            assert_eq!(row.interaction_endpoint.is_none(), key != "nativeIdentity");
        }
        let mut value = fixture();
        value["resource"]["terminalInventory"]["resources"][0]["title"] = json!(7);
        let row = decode(value).unwrap().agents.remove(0);
        assert_eq!(row.pane_id.as_deref(), Some("pane.one"));
        assert!(row.native_identity.is_none() && row.interaction_endpoint.is_none());
    }
}
