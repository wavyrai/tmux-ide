#![allow(clippy::unwrap_used)]
use super::*;
fn scope() -> ServerScope {
    ServerScope {
        server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
        generation: "d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
    }
}
fn resource() -> serde_json::Value {
    let scope = scope();
    serde_json::json!({"version":1,"server":{"serverId":scope.server_id,"generation":scope.generation},"sessions":[{"liveSessionId":"live-session.0123456789abcdef0123","sessionName":"ordinary tmux","workspaceName":null,"paneCount":2}]})
}
#[test]
fn ordinary_sessions_do_not_gain_an_invented_workspace() {
    let result = parse(&serde_json::to_vec(&resource()).unwrap(), &scope()).unwrap();
    assert_eq!(result[0].workspace_name, None);
    assert_eq!(result[0].pane_count, 2);
}
#[test]
fn session_generation_and_required_fields_are_fenced() {
    let mut wrong = resource();
    wrong["server"]["generation"] = "different".into();
    assert!(matches!(
        parse(&serde_json::to_vec(&wrong).unwrap(), &scope()),
        Err(Error::ServerChanged)
    ));
    for field in ["liveSessionId", "sessionName", "workspaceName", "paneCount"] {
        let mut missing = resource();
        missing["sessions"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
        assert!(
            parse(&serde_json::to_vec(&missing).unwrap(), &scope()).is_err(),
            "{field}"
        );
    }
    let mut malformed = resource();
    malformed["sessions"][0]["liveSessionId"] = "display-name".into();
    assert!(parse(&serde_json::to_vec(&malformed).unwrap(), &scope()).is_err());
}

fn resource_v2() -> serde_json::Value {
    let mut value = resource();
    value["version"] = 2.into();
    let session = &mut value["sessions"][0];
    session["windowCount"] = 3.into();
    session["lastActivity"] = 1_793_635_178_i64.into();
    session["favicon"] = serde_json::json!({"mime": "image/svg+xml", "data": "PHN2Zy8+"});
    value
}
#[test]
fn version_2_carries_windows_activity_and_favicon() {
    let result = parse(&serde_json::to_vec(&resource_v2()).unwrap(), &scope()).unwrap();
    assert_eq!(result[0].window_count, Some(3));
    assert_eq!(result[0].last_activity, Some(1_793_635_178));
    let favicon = result[0].favicon.as_ref().unwrap();
    assert_eq!(
        (favicon.mime.as_str(), favicon.data.as_str()),
        ("image/svg+xml", "PHN2Zy8+")
    );
    // A later version is refused, even with every version 2 field in place.
    let mut future = resource_v2();
    future["version"] = 3.into();
    assert!(parse(&serde_json::to_vec(&future).unwrap(), &scope()).is_err());
    // Activity and favicon may be null; windows may not.
    let mut nulls = resource_v2();
    nulls["sessions"][0]["lastActivity"] = serde_json::Value::Null;
    nulls["sessions"][0]["favicon"] = serde_json::Value::Null;
    let result = parse(&serde_json::to_vec(&nulls).unwrap(), &scope()).unwrap();
    assert_eq!(
        (
            result[0].last_activity.is_none(),
            result[0].favicon.is_none()
        ),
        (true, true)
    );
    for broken in [
        serde_json::json!({"windowCount": serde_json::Value::Null}),
        serde_json::json!({"windowCount": 0}),
    ] {
        let mut value = resource_v2();
        for (key, field) in broken.as_object().unwrap() {
            value["sessions"][0][key] = field.clone();
        }
        assert!(
            parse(&serde_json::to_vec(&value).unwrap(), &scope()).is_err(),
            "{broken}"
        );
    }
}
#[test]
fn version_1_still_parses_and_may_not_carry_version_2_fields() {
    let result = parse(&serde_json::to_vec(&resource()).unwrap(), &scope()).unwrap();
    assert_eq!(
        (
            result[0].window_count,
            result[0].last_activity,
            result[0].favicon.is_none()
        ),
        (None, None, true)
    );
    let mut mixed = resource();
    mixed["sessions"][0]["windowCount"] = 2.into();
    assert!(parse(&serde_json::to_vec(&mixed).unwrap(), &scope()).is_err());
    let mut future = resource();
    future["version"] = 3.into();
    assert!(parse(&serde_json::to_vec(&future).unwrap(), &scope()).is_err());
}

/// #806: version 3 adds the largest window's pane count, which a stream of
/// one window must fit. It can't exceed the session's panes, and only
/// version 3 carries it.
#[test]
fn version_3_carries_the_largest_window_pane_count() {
    let mut v3 = resource_v2();
    v3["version"] = 3.into();
    v3["sessions"][0]["paneCount"] = 30.into();
    v3["sessions"][0]["largestWindowPaneCount"] = 12.into();
    let result = parse(&serde_json::to_vec(&v3).unwrap(), &scope()).unwrap();
    assert_eq!(result[0].largest_window_pane_count, Some(12));
    assert_eq!(result[0].window_count, Some(3));
    let mut over = v3.clone();
    over["sessions"][0]["largestWindowPaneCount"] = 31.into();
    assert!(parse(&serde_json::to_vec(&over).unwrap(), &scope()).is_err());
    let mut equal = v3.clone();
    equal["sessions"][0]["largestWindowPaneCount"] = 30.into();
    assert!(parse(&serde_json::to_vec(&equal).unwrap(), &scope()).is_ok());
    let mut missing = v3.clone();
    missing["sessions"][0]
        .as_object_mut()
        .unwrap()
        .remove("largestWindowPaneCount");
    assert!(parse(&serde_json::to_vec(&missing).unwrap(), &scope()).is_err());
    let mut early = resource_v2();
    early["sessions"][0]["largestWindowPaneCount"] = 1.into();
    assert!(parse(&serde_json::to_vec(&early).unwrap(), &scope()).is_err());
    assert_eq!(
        parse(&serde_json::to_vec(&resource_v2()).unwrap(), &scope()).unwrap()[0]
            .largest_window_pane_count,
        None
    );
}

/// #1190: a session this app can't read is left out, and the others stand.
#[test]
fn a_row_of_a_later_daemon_is_left_out_and_later_fields_are_ignored() {
    use crate::from_the_future::{with_extra_fields, with_today};
    for (adds, list, today) in with_today("sessions") {
        assert_eq!(adds, "favicon type", "say here what a later {adds} does");
        let scope: ServerScope = serde_json::from_value(list["server"].clone()).unwrap();
        let read = |list: &serde_json::Value| parse(list.to_string().as_bytes(), &scope);
        let both = read(&today).unwrap();
        assert_eq!(read(&with_extra_fields(&today)).unwrap(), both);
        // The type is not this reader's to judge: the row stands.
        assert_eq!(read(&list).unwrap().len(), 2);
        let mut broken = today;
        broken["sessions"][0]["paneCount"] = "many".into();
        assert_eq!(read(&broken).unwrap(), both[1..]);
        broken["sessions"][1]["windowCount"] = 0.into();
        assert!(matches!(read(&broken), Err(Error::ResourceFormat)));
    }
}

/// #1197: the lists of the three versions, from the examples the daemon's own
/// tests read too.
#[test]
fn the_lists_of_a_later_daemon_are_read_as_the_examples_say() {
    for version in 1..=3 {
        let name = format!("version {version}");
        crate::from_the_future::check_reader(("sessions", &name), "rust", |list| {
            let scope = ServerScope {
                server_id: "tmux-server.0123456789abcdef0123456789abcdef".into(),
                generation: "12345678-1234-4234-8234-123456789abc".into(),
            };
            let read = parse(list.to_string().as_bytes(), &scope).ok()?;
            let (row, sent) = (&read[0], &list["sessions"][0]);
            let favicon = (row.favicon.as_ref())
                .map(|icon| serde_json::json!({"mime": icon.mime, "data": icon.data}));
            for (field, value) in [
                ("liveSessionId", serde_json::json!(row.live_session_id)),
                ("sessionName", serde_json::json!(row.session_name)),
                ("workspaceName", serde_json::json!(row.workspace_name)),
                ("paneCount", serde_json::json!(row.pane_count)),
                ("windowCount", serde_json::json!(row.window_count)),
                ("lastActivity", serde_json::json!(row.last_activity)),
                ("favicon", serde_json::json!(favicon)),
                (
                    "largestWindowPaneCount",
                    serde_json::json!(row.largest_window_pane_count),
                ),
            ] {
                assert_eq!(value, sent[field], "{name}: {field}");
            }
            Some(read)
        });
    }
}
