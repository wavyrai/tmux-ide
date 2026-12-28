//! The store as the kit draws it: links, turns, rows, permissions and the
//! not-installed state, from the recorded daemon lane and from items made
//! here in the contract's own JSON.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use super::*;
use crate::chat_kit::model::{Answer, DiffLine, Primary};
use herdr_client::tmux_daemon::ChatSnapshot;
use serde_json::{Value, json};

/// The recorded daemon's last snapshot of its chat (seq 33).
fn recorded() -> ChatSnapshot {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../packages/contracts/src/__tests__/fixtures/chat-lane-recorded.json");
    let frames: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    serde_json::from_value(frames["fresh"][1]["snapshot"].clone()).unwrap()
}

fn item(value: Value) -> ChatItem {
    serde_json::from_value(value).unwrap()
}

fn head(id: u64, kind: &str) -> Value {
    json!({"id": format!("i{id}"), "revision": 1, "seq": id, "turn": 1, "type": kind})
}

fn with(mut head: Value, fields: Value) -> ChatItem {
    head.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    item(head)
}

fn status(phase: &str) -> ChatStatus {
    serde_json::from_value(json!({"phase": phase, "harness": "claude-code",
        "title": {"text": "New chat", "source": "default"},
        "login": {"kind": "subscription", "plan": "max", "label": "Claude Max subscription"},
        "lastStopReason": null, "mode": null, "usage": {"used": 50000, "size": 200000}}))
    .unwrap()
}

fn this_chat() -> ChatId {
    ChatId::try_from("chat_projected".to_owned()).unwrap()
}

fn project(items: &[ChatItem], status: Option<&ChatStatus>, link: ChatLink) -> ViewModel {
    view_model(&Inputs {
        chat: &this_chat(),
        items,
        status,
        omitted: 0,
        link,
        saving: None,
        lane: LaneState::Live,
        harness: ChatHarness::ClaudeCode,
        machine: Machine::this_mac(),
    })
}

fn tool(id: u64, kind: &str, title: &str, state: &str) -> ChatItem {
    with(
        head(id, "tool"),
        json!({"toolCallId": format!("c{id}"), "kind": kind, "title": title, "status": state,
            "input": {}, "output": "", "diff": []}),
    )
}

fn permission(id: u64, state: Value) -> ChatItem {
    with(
        head(id, "permission"),
        json!({"key": "p1", "toolCallId": null, "title": "Run rm -rf build", "detail": "rm -rf build",
            "options": [
                {"optionId": "allow", "name": "Allow once", "kind": "allow_once"},
                {"optionId": "always", "name": "Always allow rm", "kind": "allow_always"},
                {"optionId": "reject", "name": "Reject", "kind": "reject_once"},
                {"optionId": "never", "name": "Never", "kind": "reject_always"}],
            "state": state}),
    )
}

/// The recorded chat: two turns of talk, an edit with its diff, an answered
/// permission, the agent's thought left out, and the header from the status.
#[test]
fn the_recorded_chat_draws_its_talk_its_edit_and_its_answer() {
    let snapshot = recorded();
    let vm = project(&snapshot.items, Some(&snapshot.status), ChatLink::Live);
    assert_eq!(vm.login.as_deref(), Some("Claude API key"));
    assert_eq!(vm.title(), "Agent title", "the agent named the chat");
    assert_eq!(vm.link, Link::Live);
    assert!(
        vm.permission.is_none(),
        "the recorded permission was answered"
    );
    let users: Vec<&str> = (vm.items.iter())
        .filter_map(|i| match i {
            Item::User { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        users,
        [
            "stream please",
            "diff please",
            "permission please",
            "title please",
            "hang please"
        ]
    );
    assert!(vm.items.contains(&Item::Assistant {
        markdown: "Hello world".into(),
        streaming: false,
    }));
    let edit = vm.items.iter().find_map(|i| match i {
        Item::Tools { steps } => steps.first(),
        _ => None,
    });
    let edit = edit.expect("the edit with its diff is a row of its own");
    assert_eq!(
        (edit.verb.as_str(), edit.subject.as_str()),
        ("Edit", "src/a.ts")
    );
    let diff = edit.diff.as_ref().unwrap();
    assert_eq!(diff.lines[0], DiffLine::Hunk("/work/src/a.ts".into()));
    assert!(vm.items.contains(&Item::Notice(Notice::Text(
        "Run rm -rf build · Allow once".into()
    ))));
}

/// Answers show only while the lane and the chat are both live (#895
/// decision 8, and review-886's N2 on #894: a resubscribe's catch-up may
/// say the permission was answered).
#[test]
fn a_waiting_permission_shows_its_answers_only_while_live() {
    let items = [permission(1, json!({"status": "pending"}))];
    let s = status("waiting");
    let cases = [
        (LaneState::Live, ChatLink::Live, Link::Live, true),
        (LaneState::Live, ChatLink::Opening, Link::Opening, false),
        (
            LaneState::Live,
            ChatLink::UnknownChat,
            Link::Gone(Gone::UnknownChat),
            false,
        ),
        (
            LaneState::Live,
            ChatLink::TooMany,
            Link::Gone(Gone::TooMany),
            false,
        ),
        (
            LaneState::Connecting,
            ChatLink::Opening,
            Link::Connecting,
            false,
        ),
        (
            LaneState::Live,
            ChatLink::Away,
            Link::Away {
                attempt: 0,
                next_in: Duration::from_secs(2),
            },
            false,
        ),
        (
            LaneState::Down { failures: 3 },
            ChatLink::Away,
            Link::Away {
                attempt: 3,
                next_in: Duration::from_secs(8),
            },
            false,
        ),
        (
            LaneState::Down { failures: 9 },
            ChatLink::Away,
            Link::Away {
                attempt: 9,
                next_in: Duration::from_secs(60),
            },
            false,
        ),
    ];
    for (lane, chat, shown, answers) in cases {
        let vm = view_model(&Inputs {
            chat: &this_chat(),
            items: &items,
            status: Some(&s),
            omitted: 0,
            link: chat,
            saving: None,
            lane,
            harness: ChatHarness::ClaudeCode,
            machine: Machine::this_mac(),
        });
        assert_eq!(vm.link, shown, "{lane:?} {chat:?}");
        assert_eq!(vm.answers_shown(), answers, "{lane:?} {chat:?}");
        assert!(vm.permission.is_some(), "the request shows in every state");
        // Only a link that is up sends (review item 3).
        let sends = matches!(shown, Link::Live | Link::Opening);
        assert_eq!(vm.send_kind(false).is_some(), sends, "{lane:?} {chat:?}");
    }
}

#[test]
fn a_waiting_permission_is_the_card_and_a_settled_one_a_line() {
    let items = [permission(1, json!({"status": "pending"}))];
    let vm = project(&items, Some(&status("waiting")), ChatLink::Live);
    let card = vm.permission.unwrap();
    assert_eq!(card.title, "Claude Code asks: Run rm -rf build");
    assert_eq!(card.body, "rm -rf build");
    assert_eq!(card.always.as_deref(), Some("Always allow rm"));
    assert_eq!(
        card.more,
        vec![KitOption {
            id: "never".into(),
            label: "Never".into(),
            lasting: false,
        }]
    );
    assert!(vm.items.is_empty(), "the card is not a row");
    for (state, line) in [
        (
            json!({"status": "answered", "optionId": "reject", "by": "lane:x"}),
            "Run rm -rf build · Reject",
        ),
        (
            json!({"status": "cancelled"}),
            "Run rm -rf build · canceled",
        ),
        (
            json!({"status": "agent_gone"}),
            "Run rm -rf build · the agent exited",
        ),
    ] {
        let items = [permission(1, state)];
        let vm = project(&items, Some(&status("idle")), ChatLink::Live);
        assert!(vm.permission.is_none());
        assert_eq!(vm.items, vec![Item::Notice(Notice::Text(line.into()))]);
    }
}

#[test]
fn an_answer_picks_the_option_of_its_kind() {
    let ChatItem::Permission(request) = permission(1, json!({"status": "pending"})) else {
        unreachable!()
    };
    let pick = |answer: Answer| option_for(&request, &answer);
    assert_eq!(pick(Answer::Allow).as_deref(), Some("allow"));
    assert_eq!(pick(Answer::AllowAlways).as_deref(), Some("always"));
    assert_eq!(pick(Answer::Deny).as_deref(), Some("reject"));
    assert_eq!(
        pick(Answer::Option("never".into())).as_deref(),
        Some("never")
    );
    assert_eq!(pick(Answer::Option("made-up".into())), None);
    // An agent that offers only "reject always" is still denied by Deny.
    let ChatItem::Permission(mut only) = permission(1, json!({"status": "pending"})) else {
        unreachable!()
    };
    only.options.retain(|o| o.option_id == "never");
    assert_eq!(option_for(&only, &Answer::Deny).as_deref(), Some("never"));
    assert_eq!(option_for(&only, &Answer::Allow), None);
}

/// #895 decisions 7 and 9: a running chat streams into its last message and
/// shows Stop; a stopped one (the daemon restarted) shows Resume.
#[test]
fn the_phase_sets_the_turn_and_the_streaming_caret() {
    let said = with(head(2, "agent_text"), json!({"text": "Hel"}));
    let items = [
        with(
            head(1, "user"),
            json!({"text": "hi", "clientMsgId": null, "by": "lane:x"}),
        ),
        said,
    ];
    for (phase, primary, streaming) in [
        ("running", Primary::Stop, true),
        ("starting", Primary::Stop, true),
        ("stopping", Primary::Stop, true),
        ("idle", Primary::Send { ready: false }, false),
        ("failed", Primary::Send { ready: false }, false),
        ("stopped", Primary::Resume, false),
    ] {
        let vm = project(&items, Some(&status(phase)), ChatLink::Live);
        assert_eq!(vm.primary(true), primary, "{phase}");
        assert_eq!(
            vm.items.last(),
            Some(&Item::Assistant {
                markdown: "Hel".into(),
                streaming
            }),
            "{phase}"
        );
    }
    let restart = with(
        head(3, "notice"),
        json!({"text": "Daemon restarted: the turn was interrupted"}),
    );
    let vm = project(&[restart], Some(&status("stopped")), ChatLink::Live);
    assert_eq!(vm.items, vec![Item::Notice(Notice::DaemonRestarted)]);
    assert_eq!(vm.turn, Turn::Interrupted);
}

/// Finished tool calls fold into one steps row; a running one, or an edit
/// with its diff, is a row of its own. A title's own verb is not repeated.
#[test]
fn finished_tools_fold_and_a_running_one_shows() {
    let items = [
        tool(1, "read", "Read src/a.rs", "completed"),
        tool(2, "search", "Search lane", "completed"),
        tool(3, "execute", "cargo test", "in_progress"),
    ];
    let vm = project(&items, Some(&status("running")), ChatLink::Live);
    let [Item::Steps { steps: folded }, Item::Tools { steps: live }] = vm.items.as_slice() else {
        panic!("{:?}", vm.items)
    };
    assert_eq!(folded.len(), 2);
    assert_eq!(
        (folded[0].verb.as_str(), folded[0].subject.as_str()),
        ("Read", "src/a.rs")
    );
    assert_eq!(folded[1].subject, "lane");
    assert_eq!(
        (live[0].verb.as_str(), live[0].subject.as_str()),
        ("Run", "cargo test")
    );
    assert_eq!(live[0].status, StepStatus::Running);
    // The turn ended under it: the step stopped.
    let vm = project(&items, Some(&status("idle")), ChatLink::Live);
    let Some(Item::Steps { steps }) = vm.items.last() else {
        panic!("{:?}", vm.items)
    };
    assert_eq!(steps.len(), 3);
    assert_eq!(steps[2].status, StepStatus::Stopped);
}

/// #895 decision 10: a chat whose adapter is missing shows how to set it up.
/// Until S8 detects adapters, a failed start whose spawn found no command
/// is how the app knows. Any other failure is a failure, shown as a line.
#[test]
fn a_missing_adapter_shows_the_not_installed_state() {
    let failed = with(
        head(2, "error"),
        json!({"text": "The agent could not start: spawn claude-agent-acp ENOENT"}),
    );
    let user = with(
        head(1, "user"),
        json!({"text": "hi", "clientMsgId": null, "by": "lane:x"}),
    );
    let vm = project(
        &[user.clone(), failed.clone()],
        Some(&status("failed")),
        ChatLink::Live,
    );
    let Install::Missing(missing) = &vm.install else {
        panic!("{:?}", vm.install)
    };
    assert_eq!(missing.command, DOCTOR);
    assert_eq!(missing.agents[0].0, Agent::claude_code());
    // Not failed now, or failed for another reason: the transcript shows.
    let vm = project(
        &[user.clone(), failed.clone()],
        Some(&status("idle")),
        ChatLink::Live,
    );
    assert_eq!(vm.install, Install::Found);
    let denied = with(
        head(2, "error"),
        json!({"text": "The agent could not start: spawn claude-agent-acp EACCES"}),
    );
    let vm = project(
        &[user.clone(), denied],
        Some(&status("failed")),
        ChatLink::Live,
    );
    assert_eq!(
        vm.install,
        Install::Found,
        "found but not runnable is not missing"
    );
    let crashed = with(
        head(2, "error"),
        json!({"text": "The agent exited with code 1."}),
    );
    let vm = project(&[user, crashed], Some(&status("failed")), ChatLink::Live);
    assert_eq!(vm.install, Install::Found);
    assert_eq!(
        vm.items.last(),
        Some(&Item::Notice(Notice::Text(
            "The agent exited with code 1.".into()
        )))
    );
}

#[test]
fn the_header_comes_from_the_status() {
    let mut s = status("idle");
    let vm = project(&[], Some(&s), ChatLink::Live);
    assert_eq!(vm.login.as_deref(), Some("Claude Max subscription"));
    assert_eq!(vm.usage, Some(25));
    assert_eq!(vm.title, None);
    s.title.text = "Fix the lane".into();
    s.title.source = TitleSource::Agent;
    assert_eq!(
        project(&[], Some(&s), ChatLink::Live).title(),
        "Fix the lane"
    );
    // Before the first snapshot: the badge's agent, "New chat", no login.
    let vm = project(&[], None, ChatLink::Opening);
    assert_eq!(vm.agent, Agent::claude_code());
    assert_eq!(vm.title(), model::UNTITLED);
    assert_eq!(vm.login, None);
}

#[test]
fn a_chat_the_daemon_lost_or_left_out_says_so() {
    let vm = project(&[], None, ChatLink::UnknownChat);
    assert_eq!(
        vm.items,
        vec![Item::Notice(Notice::Text(
            "This chat is no longer on This Mac.".into()
        ))]
    );
    let vm = view_model(&Inputs {
        chat: &this_chat(),
        items: &[],
        status: None,
        omitted: 3,
        link: ChatLink::Live,
        saving: None,
        lane: LaneState::Live,
        harness: ChatHarness::ClaudeCode,
        machine: Machine::this_mac(),
    });
    assert_eq!(
        vm.items,
        vec![Item::Notice(Notice::Text(
            "3 earlier items not shown".into()
        ))]
    );
}

/// An answer under More always says something, and one that lasts says so.
#[test]
fn more_never_offers_a_blank_or_an_unmarked_lasting_answer() {
    let ChatItem::Permission(mut request) = permission(1, json!({"status": "pending"})) else {
        unreachable!()
    };
    let extra = |id: &str, name: &str, kind| PermissionOption {
        option_id: id.into(),
        name: name.into(),
        kind,
    };
    request.options.pop();
    request.options.extend([
        extra("a", "OK", PermissionOptionKind::AllowAlways),
        extra("b", " ", PermissionOptionKind::AllowAlways),
        extra("c", "", PermissionOptionKind::RejectAlways),
    ]);
    let vm = project(
        &[ChatItem::Permission(request)],
        Some(&status("waiting")),
        ChatLink::Live,
    );
    let more: Vec<_> = vm.permission.unwrap().more;
    let labels: Vec<_> = more.iter().map(|o| (o.label.as_str(), o.lasting)).collect();
    assert_eq!(
        labels,
        [
            ("OK", true),
            ("Allow", true),
            ("Deny, and remember it", false)
        ]
    );
}

/// What a later daemon adds shows as something true, and never as an answer
/// the user can give (#1190).
#[test]
fn what_a_later_daemon_adds_is_left_out_or_said() {
    let later = with(head(1, "from_the_future"), json!({"picture": "x"}));
    let vm = project(&[later], Some(&status("idle")), ChatLink::Live);
    assert_eq!(
        vm.items,
        [Item::Notice(Notice::Text(
            "This version can't show this item".into()
        ))]
    );

    let ChatItem::Permission(mut asked) = permission(1, json!({"status": "pending"})) else {
        unreachable!()
    };
    for option in &mut asked.options[1..] {
        option.kind = serde_json::from_value(json!("from_the_future")).unwrap();
    }
    let vm = project(
        &[ChatItem::Permission(asked.clone())],
        Some(&status("waiting")),
        ChatLink::Live,
    );
    let card = vm.permission.unwrap();
    assert!(card.more.is_empty() && card.always.is_none());
    assert_eq!(option_for(&asked, &Answer::Allow).as_deref(), Some("allow"));
    for answer in [
        Answer::AllowAlways,
        Answer::Deny,
        Answer::Option("always".into()),
        Answer::Option("never".into()),
    ] {
        assert_eq!(option_for(&asked, &answer), None, "{answer:?}");
    }

    let settled = permission(1, json!({"status": "from_the_future"}));
    let vm = project(&[settled], Some(&status("waiting")), ChatLink::Live);
    assert!(vm.permission.is_none());

    let vm = project(&[], Some(&status("from_the_future")), ChatLink::Refused);
    assert_eq!(vm.link, Link::Gone(Gone::Refused));
    assert_eq!(vm.turn, Turn::Idle);
}
