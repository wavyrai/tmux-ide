//! What is sent for a new session and for a rename, to daemons as released.
use super::*;

const LIVE: &str = "live-session.0123456789abcdef0123";
const CODE: &str = "54e580f83aba2dc7146c";

/// A server's sessions as 2.9.12 lists them: name and workspace.
fn sessions(listed: &[(&str, Option<&str>)]) -> String {
    let scope = server_scope();
    let sessions: Vec<_> = listed
        .iter()
        .enumerate()
        .map(|(at, (name, workspace))| {
            serde_json::json!({
                "liveSessionId": format!("live-session.{at:020x}"),
                "sessionName": name,
                "workspaceName": workspace,
                "paneCount": 1,
            })
        })
        .collect();
    response(&serde_json::json!({
        "version": 1,
        "server": {"serverId": scope.server_id, "generation": scope.generation},
        "sessions": sessions,
    }))
}
fn pane() -> EditorTarget {
    EditorTarget {
        generation: server_scope().generation,
        workspace_name: "work".into(),
        live_session_id: LIVE.into(),
        semantic_pane_id: "pane.0123456789abcdef".into(),
    }
}
fn folder(directory: &str) -> String {
    let (scope, pane) = (server_scope(), pane());
    response(&serde_json::json!({
        "version": 1,
        "server": {"serverId": scope.server_id, "generation": scope.generation},
        "context": {
            "generation": pane.generation,
            "workspaceName": pane.workspace_name,
            "liveSessionId": pane.live_session_id,
            "semanticPaneId": pane.semantic_pane_id,
            "cwd": {"kind": "absolute", "path": directory},
            "directory": directory,
        },
    }))
}
/// Runs `act` against a daemon that answers each path as `replies` says, and
/// returns the requests with a body. When the daemon is asked who it is
/// depends on what ran before, so nothing here counts requests.
fn against<T>(replies: Vec<(&str, String)>, act: impl FnOnce(&ServerClient) -> T) -> (T, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut replies: Vec<(String, String)> = replies
        .into_iter()
        .map(|(path, reply)| (path.to_owned(), reply))
        .collect();
    let worker = thread::spawn(move || {
        let mut posted = String::new();
        for socket in listener.incoming() {
            let mut socket = std::io::BufReader::new(socket.unwrap());
            let (mut line, mut length) = (String::new(), 0);
            std::io::BufRead::read_line(&mut socket, &mut line).unwrap();
            let asked = line.clone();
            while line != "\r\n" {
                line.clear();
                std::io::BufRead::read_line(&mut socket, &mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut sent = vec![0; length];
            socket.read_exact(&mut sent).unwrap();
            let sent = String::from_utf8(sent).unwrap();
            if asked.starts_with("STOP") {
                return posted;
            }
            if asked.starts_with("POST") {
                posted.push_str(&asked);
                posted.push_str(&sent);
                posted.push('\n');
            }
            let reply = if asked.contains("/identity") {
                response(&identity())
            } else if asked.contains("/tmux-servers ") {
                response(&registrations())
            } else {
                let at = replies.iter().position(|(path, _)| asked.contains(path));
                replies.remove(at.unwrap()).1
            };
            // The app makes the id of a rename itself, and the answer has it.
            let body = serde_json::from_str::<serde_json::Value>(&sent).unwrap_or_default();
            let its = body["operationId"].as_str().unwrap_or(ASKED);
            let reply = reply.replace(ASKED, its);
            socket.get_mut().write_all(reply.as_bytes()).unwrap();
        }
        posted
    });
    let sandbox = Sandbox::new();
    let path = sandbox.record(&value(port));
    let daemon = std::sync::Arc::new(LocalDaemon::discover(&path).unwrap());
    let client = daemon.select_server(&server_scope()).unwrap();
    let done = act(&client);
    let mut stop = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    stop.write_all(b"STOP / HTTP/1.1\r\n\r\n").unwrap();
    (done, worker.join().unwrap())
}
/// The body of the last request.
fn body(requests: &str) -> serde_json::Value {
    serde_json::from_str(requests.lines().last().unwrap()).unwrap()
}

#[test]
fn a_session_beside_a_pane_takes_its_folder_and_a_free_name() {
    let (made, coded) = (format!("api-{CODE}"), format!("api-2-{CODE}"));
    let listed = [
        (made.as_str(), Some(made.as_str())),
        // Renamed, and its first name still leads to it.
        ("release", Some(coded.as_str())),
        // Not made by the app.
        ("api-3", None),
    ];
    let replies = vec![
        ("/pane-editor-context", folder("/srv/api")),
        ("/sessions?", sessions(&listed)),
    ];
    let (plan, _) = against(replies, |client| {
        client.plan_session(Some(&pane()), &["api-4".into()])
    });
    let plan = plan.unwrap();
    assert_eq!(
        (plan.name.as_str(), plan.cwd.as_deref()),
        ("api-5", Some("/srv/api"))
    );
}
/// The pane's folder counts, whatever its name: only the session's name is
/// made up when the folder's can't be one.
#[test]
fn a_folder_that_gives_no_name_is_still_the_folder() {
    for directory in ["/srv/проект", "/srv/プロジェクト", "/Users/me", "/"] {
        let replies = vec![
            ("/pane-editor-context", folder(directory)),
            ("/sessions?", sessions(&[])),
        ];
        let (plan, _) = against(replies, |c| c.plan_session(Some(&pane()), &[]));
        let plan = plan.unwrap();
        assert_eq!(plan.cwd.as_deref(), Some(directory));
        assert_eq!(plan.name.split('-').count(), 2, "{}", plan.name);
    }
}
#[test]
fn without_a_pane_the_daemon_chooses_the_folder() {
    for replies in [
        vec![("/sessions?", sessions(&[]))],
        // The pane is gone, or its folder can't be read.
        vec![
            (
                "/pane-editor-context",
                "HTTP/1.1 503 Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                    .into(),
            ),
            ("/sessions?", sessions(&[])),
        ],
    ] {
        let beside = (replies.len() > 1).then(pane);
        let (plan, _) = against(replies, |c| c.plan_session(beside.as_ref(), &[]));
        let plan = plan.unwrap();
        assert_eq!(plan.cwd, None);
        assert_eq!(plan.name.split('-').count(), 2, "{}", plan.name);
    }
}
fn receipt(plan: &SessionPlan, outcome: &str, live: Option<&str>) -> String {
    let mut receipt = serde_json::json!({
        "operationId": plan.operation_id.to_string(),
        "daemonInstanceId": server_scope().generation,
        "outcome": outcome,
        "fleetSessionId": "session.0123456789abcdef",
        "workspaceName": format!("api-{CODE}"),
        "displayName": "api",
    });
    if let Some(live) = live {
        receipt["liveSessionId"] = live.into();
    }
    response(&receipt)
}
fn plan(cwd: Option<&str>) -> SessionPlan {
    SessionPlan {
        operation_id: uuid::Uuid::new_v4(),
        name: "api".into(),
        cwd: cwd.map(str::to_owned),
    }
}
/// Released daemons refuse a field that they don't know.
#[test]
fn only_fields_that_released_daemons_know_are_sent() {
    for cwd in [None, Some("/srv/api")] {
        let plan = plan(cwd);
        let replies = vec![("/sessions/create", receipt(&plan, "created", Some(LIVE)))];
        let (created, requests) = against(replies, |client| client.create_session(&plan));
        let created = created.unwrap();
        assert!(!created.name_was_taken());
        assert_eq!(created.live_session_id.as_deref(), Some(LIVE));
        let mut intent = serde_json::json!({
            "displayName": "api",
            "includeLiveSessionId": true,
            "expectedDaemonInstanceId": server_scope().generation,
        });
        if let Some(cwd) = cwd {
            intent["cwd"] = cwd.into();
        }
        assert_eq!(body(&requests)["intent"], intent);
    }
}
/// The daemon found the session there already and leaves its live id out: the
/// list has it.
#[test]
fn a_session_that_was_there_already_can_still_be_opened() {
    let plan = plan(None);
    let made = format!("api-{CODE}");
    let replies = vec![
        ("/sessions/create", receipt(&plan, "adopted", None)),
        (
            "/sessions?",
            sessions(&[("other", None), (&made, Some(&made))]),
        ),
    ];
    let (created, _) = against(replies, |client| client.create_session(&plan));
    let created = created.unwrap();
    assert!(created.name_was_taken());
    let live = format!("live-session.{:020x}", 1);
    assert_eq!(created.live_session_id, Some(live));
}
/// In a reply: the operation id of the request. As long as a real one.
const ASKED: &str = "the-operation-id-of-the-request-here";
fn renamed() -> String {
    response(&renamed_answer())
}
fn renamed_answer() -> serde_json::Value {
    serde_json::json!({
        "operationId": ASKED,
        "daemonInstanceId": server_scope().generation,
        "workspaceName": "work-2",
        "verb": "workspace.rename",
        "outcome": "applied",
        "scope": "session",
        "name": "my build",
    })
}
/// A session that nobody opened yet has no workspace: opening gives one.
fn opened() -> String {
    let scope = server_scope();
    response(&serde_json::json!({
        "version": 1,
        "server": {"serverId": scope.server_id, "generation": scope.generation},
        "workspaceName": "work-2",
        "liveSessionId": LIVE,
    }))
}
fn refused(status: &str) -> String {
    format!("HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}")
}
#[test]
fn a_rename_goes_to_the_session_by_its_workspace() {
    let (done, requests) = against(
        vec![("/open ", opened()), ("/mutations", renamed())],
        |client| client.rename_session(LIVE, "my build"),
    );
    done.unwrap();
    assert!(requests.contains("/mutations "), "{requests}");
    assert_eq!(
        body(&requests)["intent"],
        serde_json::json!({
            "verb": "workspace.rename",
            "scope": "session",
            "workspaceName": "work-2",
            "name": "my build",
        })
    );
}
/// The daemon did something then, but nobody here knows what: not done, not
/// failed, and not sent again.
#[test]
fn a_rename_with_another_answer_is_uncertain() {
    for (field, other) in [
        ("operationId", "12d14eac-0000-4000-8000-000000000009"),
        ("daemonInstanceId", "12d14eac-0000-4000-8000-000000000009"),
        ("workspaceName", "work-3"),
        ("verb", "workspace.zoom"),
        ("name", "other"),
        ("outcome", "from_the_future"),
        ("outcome", "refused"),
        ("outcome", ""),
    ] {
        let mut answer = renamed_answer();
        answer[field] = other.into();
        let mut without = renamed_answer();
        without.as_object_mut().unwrap().remove(field).unwrap();
        for answer in [answer, without] {
            let replies = vec![("/open ", opened()), ("/mutations", response(&answer))];
            let (done, requests) = against(replies, |c| c.rename_session(LIVE, "my build"));
            let sent = body(&requests)["operationId"].clone();
            assert!(
                matches!(&done, Err(Error::ActionUncertain { operation_id, .. })
                    if sent == operation_id.to_string()),
                "{answer}: {done:?}"
            );
            assert_eq!(requests.matches("/mutations ").count(), 1);
        }
    }
}
/// The window's own stream has just closed and the daemon still counts it.
#[test]
fn a_rename_is_asked_again_while_the_session_is_being_let_go() {
    let replies = vec![
        ("/open ", opened()),
        ("/mutations", refused("409 Conflict")),
        ("/mutations", refused("409 Conflict")),
        ("/mutations", renamed()),
    ];
    let (done, requests) = against(replies, |c| c.rename_session(LIVE, "my build"));
    done.unwrap();
    let asked: Vec<_> = (requests.lines())
        .filter(|line| line.contains("workspace.rename"))
        .collect();
    assert_eq!(asked.len(), 3);
    assert!(asked.iter().all(|line| *line == asked[0]), "{requests}");
}
fn capabilities(offer: Option<serde_json::Value>) -> String {
    let mut capabilities = serde_json::json!({"semanticMultiplexer": {"available": true}});
    if let Some(offer) = offer {
        capabilities["sessionRename"] = offer;
    }
    response(&serde_json::json!({"status": "ok", "capabilities": capabilities}))
}
/// Refused to the end: someone else has it open for a released daemon, and
/// for a newer one it is something else.
#[test]
fn a_refusal_says_open_elsewhere_only_for_a_daemon_that_minds() {
    let offer = serde_json::json!({"version": 1, "whileOpen": true});
    for (offer, elsewhere) in [(None, true), (Some(offer), false)] {
        let mut replies = vec![("/open ", opened())];
        replies.extend((0..60).map(|_| ("/mutations", refused("409 Conflict"))));
        replies.push(("/capabilities?sessionRename=1", capabilities(offer)));
        let (done, _) = against(replies, |c| c.rename_session(LIVE, "my build"));
        match elsewhere {
            true => assert!(matches!(done, Err(Error::OpenElsewhere)), "{done:?}"),
            false => assert!(matches!(done, Err(Error::RequestStatus(409))), "{done:?}"),
        }
    }
}
#[test]
fn only_a_daemon_that_says_so_renames_an_open_session() {
    let offers = [
        (capabilities(None), false),
        (refused("404 Not Found"), false),
        (
            capabilities(Some(serde_json::json!({"version": 1, "whileOpen": true}))),
            true,
        ),
        (
            capabilities(Some(serde_json::json!({"version": 1, "whileOpen": false}))),
            false,
        ),
        (
            capabilities(Some(serde_json::json!({"version": 2, "whileOpen": true}))),
            false,
        ),
    ];
    for (answer, expected) in offers {
        let replies = vec![("/capabilities?sessionRename=1", answer)];
        let (offered, _) = against(replies, ServerClient::renames_while_open);
        assert_eq!(offered.unwrap(), expected);
    }
}
/// Any other refusal is the answer: a name that is taken stays taken.
#[test]
fn a_refused_rename_is_not_asked_again() {
    let status = "503 Service Unavailable";
    let replies = vec![("/open ", opened()), ("/mutations", refused(status))];
    let (done, _) = against(replies, |c| c.rename_session(LIVE, "my build"));
    assert!(matches!(done, Err(Error::RequestStatus(503))), "{done:?}");
}
/// tmux writes a dot and a colon as something else, and the daemon would look
/// for a session that isn't there.
#[test]
fn a_name_that_tmux_would_change_is_not_sent() {
    for name in ["", " a", "a ", "-a", "a.b", "a:b", "a\nb", &"x".repeat(81)] {
        assert!(session_name_fault(name).is_some(), "{name:?}");
        let (done, _) = against(vec![], |c| c.rename_session(LIVE, name));
        assert!(matches!(done, Err(Error::ActionInput)));
    }
}
/// tmux 3.8a takes all of these names. A daemon can open a session with one
/// of the first list, and with none of the second.
#[test]
fn a_name_that_a_daemon_cannot_open_is_not_sent() {
    for name in [
        "Mijn build één",
        "a=b",
        "+x",
        "!x",
        "{x}",
        "*",
        "x*",
        "[ab]",
        "x?",
        "a;",
        "a,b",
        "a|b",
        "'",
        "a/b",
        "#x",
        "a  b",
        "проект",
        "a@b",
        "a%b",
        "a~b",
        "🚀",
    ] {
        assert_eq!(session_name_fault(name), None, "{name}");
    }
    for (name, fault) in [
        ("=y", NameFault::StartsWith('=')),
        ("@x", NameFault::StartsWith('@')),
        ("%x", NameFault::StartsWith('%')),
        ("~x", NameFault::StartsWith('~')),
        ("$x", NameFault::Has('$')),
        ("$", NameFault::Has('$')),
        ("x$", NameFault::Has('$')),
        ("a$b", NameFault::Has('$')),
        ("a\\b", NameFault::Has('\\')),
        ("a\"b", NameFault::Has('"')),
    ] {
        assert_eq!(session_name_fault(name), Some(fault), "{name}");
        assert_eq!(session_cannot_open(name), Some(fault), "{name}");
    }
    // Such a session may be there already, and opens as before.
    for name in [";", "a.b"] {
        assert!(session_name_fault(name).is_some());
        assert_eq!(session_cannot_open(name), None);
    }
}
/// #1197: the offer from the example the daemon's own tests read too.
#[test]
fn a_later_daemon_offers_the_rename_as_today() {
    let offers = ("capabilities", "every offer");
    crate::from_the_future::check_reader(offers, "sessionRename", |answer| {
        let replies = vec![("/capabilities?sessionRename=1", response(answer))];
        let (offered, _) = against(replies, ServerClient::renames_while_open);
        offered.unwrap().then_some(())
    });
}
/// #1256: only this answer says that the folder is why, and that there is no
/// session. The same status with anything else, and every other status, leave
/// open whether one was made.
#[test]
fn only_one_answer_says_that_the_folder_cannot_be_used() {
    use crate::from_the_future::{check_reader, message};
    let plan = plan(Some("/srv/gone"));
    let answer = |status: &str, body: &str| {
        let length = body.len();
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        );
        let replies = vec![("/sessions/create", reply)];
        let (done, _) = against(replies, |client| client.create_session(&plan));
        match done {
            Err(Error::ActionUncertain {
                operation_id,
                source,
            }) => {
                assert_eq!(operation_id, plan.operation_id);
                *source
            }
            done => panic!("{done:?}"),
        }
    };
    check_reader(("actions", "folder refused"), "rust", |refusal| {
        let said = answer("422 Unprocessable", &refusal.to_string());
        matches!(said, Error::FolderUnavailable).then_some(())
    });
    let refusal = message("actions", "folder refused").to_string();
    for (status, body) in [
        ("422 Unprocessable", "{}"),
        ("422 Unprocessable", ""),
        ("400 Bad Request", &*refusal),
        ("500 Internal", &*refusal),
        ("503 Unavailable", &*refusal),
    ] {
        let said = answer(status, body);
        let number: u16 = status[..3].parse().unwrap();
        assert!(
            matches!(said, Error::RequestStatus(status) if status == number),
            "{status} {body}: {said:?}"
        );
    }
}
/// #1197: what the app asks for a new session and for a rename, and how it
/// reads the answer to a rename, from the examples of the daemon's own tests.
/// A new session's answer is in `create_session_tests.rs`.
#[test]
fn the_app_and_a_later_daemon_agree_on_a_new_and_a_renamed_session() {
    use crate::from_the_future::{check_reader, message, with_ids, with_values};
    // The app makes its own operation id for a rename.
    let example = |name: &str, operation: &str| {
        let message = message("actions", name);
        let its = message["operationId"].as_str().unwrap().to_owned();
        let generation = message["expectedDaemonInstanceId"].as_str().unwrap();
        let ours = server_scope().generation;
        with_ids(&message, &[(generation, &ours), (&its, operation)])
    };
    let operation_id = uuid::Uuid::new_v4();
    let plan = SessionPlan {
        operation_id,
        name: "One".into(),
        cwd: Some("/usr".into()),
    };
    let created = vec![("/sessions/create", refused("400 Bad Request"))];
    let (_, requests) = against(created, |client| client.create_session(&plan));
    assert_eq!(
        body(&requests),
        example("session asked for", &operation_id.to_string())
    );

    let rename = |answer: &serde_json::Value| {
        let mut open = message("actions", "session opened");
        open["server"]["generation"] = server_scope().generation.into();
        let today = message("actions", "session renamed");
        let its = |field: &str| today[field].as_str().unwrap().to_owned();
        let generation = server_scope().generation;
        let ids = [
            (&*its("operationId"), ASKED),
            (&*its("daemonInstanceId"), &*generation),
        ];
        let replies = vec![
            ("/open ", response(&open)),
            ("/mutations", response(&with_ids(answer, &ids))),
        ];
        let (done, requests) = against(replies, |c| c.rename_session(LIVE, "my build"));
        let sent = body(&requests);
        let operation = sent["operationId"].as_str().unwrap();
        assert_eq!(sent, example("rename asked for", operation));
        done.ok()
    };
    let renamed = ("actions", "session renamed");
    check_reader(renamed, "rust", rename);
    for answer in with_values(renamed, "/outcome") {
        assert!(rename(&answer).is_some(), "{answer}");
    }
}
