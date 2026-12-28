#![allow(clippy::unwrap_used)]
use super::*;

const CODE_20: &str = "54e580f83aba2dc7146c";

/// The words and their order are the daemon's: `memorablePaneName` gave these.
#[test]
fn a_seed_gives_the_name_the_daemon_gives() {
    for (seed, name) in [
        ("", "brave-willow"),
        ("a", "gentle-meteor"),
        ("session-1", "warm-fern"),
        ("7f3c", "witty-raven"),
        ("één", "electric-gecko"),
    ] {
        assert_eq!(memorable(seed), name);
    }
}
#[test]
fn a_person_reads_the_name_without_its_code() {
    let made = format!("proef-{CODE_20}");
    assert_eq!(plain_name(&made), "proef");
    assert_eq!(plain_name("tmux-ide-2"), "tmux-ide-2");
    // Too short, too long, capitals, no name: not the daemon's code.
    for kept in [
        "proef-54e580f83aba2dc7146".to_owned(),
        format!("{made}0"),
        "proef-54E580F83ABA2DC7146C".to_owned(),
        format!("-{CODE_20}"),
        CODE_20.to_owned(),
    ] {
        assert_eq!(plain_name(&kept), kept);
    }
}
#[test]
fn a_name_a_person_gave_is_shown_as_it_is() {
    let mut session: Session = serde_json::from_value(serde_json::json!({
        "liveSessionId": format!("live-session.{CODE_20}"),
        "sessionName": format!("proef-{CODE_20}"),
        "workspaceName": format!("proef-{CODE_20}"),
        "paneCount": 1,
    }))
    .unwrap();
    assert_eq!(session.plain_name(), "proef");
    session.workspace_name = None;
    assert_eq!(session.plain_name(), "proef");
    // Renamed to something that looks like a code.
    session.workspace_name = Some(format!("proef-{CODE_20}"));
    session.session_name = format!("build-{}", "0".repeat(20));
    assert_eq!(session.plain_name(), session.session_name);
}
#[test]
fn a_folder_gives_its_name_as_the_daemon_keeps_it() {
    for (folder, name) in [
        ("/Users/me/dev/tmux-ide", Some("tmux-ide")),
        ("/home/me/My App/", Some("my-app")),
        ("/srv/Café_één", Some("cafe_een")),
        ("/srv/--x--", Some("x")),
        ("/Users/me", None),
        ("/home/me/", None),
        ("/var/home/me", None),
        ("/root", None),
        ("/", None),
        ("/srv/проект", None),
        ("/srv/проект-2", None),
        ("/srv/проект-api", Some("api")),
        ("/srv/2024", Some("2024")),
    ] {
        assert_eq!(project(folder).as_deref(), name, "{folder}");
    }
    let long = project(&format!("/srv/{}-b", "a".repeat(55))).unwrap();
    assert_eq!(long, "a".repeat(55));
}
#[test]
fn a_taken_name_gets_a_number_and_a_chance_name_another() {
    let taken = ["api", "api-2"];
    assert_eq!(free(Some("api"), |n| taken.contains(&n)), "api-3");
    assert_eq!(free(Some("web"), |n| taken.contains(&n)), "web");
    let long = "a".repeat(LONGEST);
    let next = free(Some(&long), |n| n == long);
    assert_eq!((next.len(), next.ends_with("a-2")), (LONGEST, true));
    let first = std::cell::RefCell::new(None::<String>);
    let name = free(None, |n| {
        let mut first = first.borrow_mut();
        n == first.get_or_insert_with(|| n.to_owned())
    });
    assert_ne!(Some(name), first.into_inner());
    // Every pair of words is taken: a number still finds one.
    let name = free(None, |n| !n.ends_with("-2"));
    assert!(name.ends_with("-2"));
}
