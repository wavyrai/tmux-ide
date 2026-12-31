#![allow(clippy::unwrap_used)]
use super::*;

fn parse(bytes: &[u8]) -> Result<Vec<ServerRegistration>, Error> {
    super::parse(bytes).map(|list| list.servers)
}
fn online() -> serde_json::Value {
    serde_json::json!({"state":"online","label":" primary ","serverId":"tmux-server.0123456789abcdef0123456789abcdef","generation":"d9c81ebd-5785-45a3-9206-a2aa497d68fc"})
}
fn resource(entries: Vec<serde_json::Value>) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({"version":1,"servers":entries})).unwrap()
}
#[test]
fn projects_online_scope_and_offline_without_granting_generation() {
    let result = parse(&resource(vec![online()])).unwrap();
    assert!(
        matches!(&result[0],ServerRegistration::Online {label,scope} if label=="primary" && scope.generation=="d9c81ebd-5785-45a3-9206-a2aa497d68fc")
    );
    let mut offline = online();
    offline["state"] = "offline".into();
    offline["generation"] = serde_json::Value::Null;
    assert!(matches!(
        &parse(&resource(vec![offline])).unwrap()[0],
        ServerRegistration::Offline { .. }
    ));
}
#[test]
fn rejects_duplicates_and_a_list_of_only_unreadable_rows() {
    assert!(parse(&resource(vec![online(), online()])).is_err());
    for (key, value) in [
        ("generation", serde_json::json!("stale")),
        ("serverId", serde_json::json!("/tmp/socket")),
        ("label", serde_json::json!("bad\nlabel")),
        ("state", serde_json::json!("offline")),
    ] {
        let mut entry = online();
        entry[key] = value;
        assert!(parse(&resource(vec![entry])).is_err());
    }
}

/// #1190: a server this app can't read is left out, and the others stand.
#[test]
fn a_row_of_a_later_daemon_is_left_out_and_later_fields_are_ignored() {
    use crate::from_the_future::{with_extra_fields, with_today};
    for (adds, list, today) in with_today("servers") {
        let read = |list: &serde_json::Value| parse(list.to_string().as_bytes()).unwrap();
        let both = read(&today);
        assert_eq!(both.len(), 2);
        assert_eq!(read(&with_extra_fields(&today)), both);
        match adds.as_str() {
            "state" => assert_eq!(read(&list), both[..1]),
            // Why a server is offline (#1257) changes nothing about its row.
            "reason" => assert_eq!(read(&list), both),
            _ => panic!("say here what a later {adds} does"),
        }
    }
    for (key, value) in [
        ("generation", serde_json::json!("stale")),
        ("serverId", serde_json::json!("/tmp/socket")),
        ("label", serde_json::json!("bad\nlabel")),
    ] {
        let mut broken = online();
        broken["serverId"] = "tmux-server.fedcba9876543210fedcba9876543210".into();
        broken[key] = value;
        assert_eq!(
            parse(&resource(vec![broken, online()])).unwrap().len(),
            1,
            "{key}"
        );
    }
}
/// #1190: a list with a server this app can't read never says that none runs.
#[test]
fn only_a_list_read_whole_says_that_no_server_is_online() {
    let offline = serde_json::json!({"state":"offline","serverId":format!("tmux-server.{}","b".repeat(32)),"label":"off","generation":null});
    let mut later = offline.clone();
    later["serverId"] = format!("tmux-server.{}", "c".repeat(32)).into();
    later["state"] = crate::from_the_future::LATER.into();
    let asked = |rows| super::parse(&resource(rows)).unwrap().none_online();
    assert!(asked(vec![]).is_ok());
    assert!(asked(vec![offline.clone()]).is_ok());
    assert!(matches!(
        asked(vec![offline, later.clone()]),
        Err(Error::ResourceFormat)
    ));
    assert!(matches!(
        asked(vec![later, online()]),
        Err(Error::ServerChanged)
    ));
}
