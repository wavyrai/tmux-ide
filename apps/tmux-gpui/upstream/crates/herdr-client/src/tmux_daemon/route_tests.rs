#![allow(clippy::unwrap_used)]
use super::super::{
    CatalogSource, Error, FleetClientState, Grant, Route, SavedMachineRegistry, UploadError,
    upload_bytes,
};
use crate::tmux_ssh::{DiscoveryError, SshTarget, TransportError, fake_daemon::Request};
use std::{io::Write, net::TcpListener, path::PathBuf, thread};

/// What the daemon of 2.9.35 wrote, by its own `updateSavedMachines` and
/// `updateFleetClientState`.
const MACHINES: &str = include_str!("released/machines-2.9.35.json");
const FLEET_VIEW: &str = include_str!("released/fleet-view-2.9.35.json");

fn ssh(target: &str) -> Route {
    SshTarget::parse(target).unwrap().into()
}
/// A machine behind a way that isn't SSH; its daemon proves `environment`.
fn stand_in(environment: &str) -> Route {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut daemon = serde_json::json!({"pid":123,"protocolVersion":4,"productVersion":"2.9.35",
        "instanceId":"d9c81ebd-5785-45a3-9206-a2aa497d68fc","startedAt":"2026-12-07T02:00:00Z",
        "environmentId":environment});
    let mut identity = daemon.clone();
    identity["ok"] = true.into();
    daemon["port"] = 4111.into();
    daemon["bindHostname"] = "127.0.0.1".into();
    daemon["authToken"] = "fixture".into();
    let descriptor = serde_json::json!({"version":1,"daemon":daemon}).to_string();
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let identity = identity.to_string();
            thread::spawn(move || {
                while let Some(request) = Request::read(&mut stream) {
                    let body = match request.path() {
                        "/identity" => identity.as_str(),
                        _ => "{}",
                    };
                    let status = request.refusal("fixture").unwrap_or(200);
                    let length = body.len();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} X\r\nContent-Length: {length}\r\n\r\n{body}"
                    );
                }
            });
        }
    });
    let name = uuid::Uuid::new_v4().simple().to_string();
    Route::stand_in(&name, port, &descriptor)
}

#[test]
fn a_released_saved_machines_file_reads_writes_and_names_its_machines_as_before() {
    let registry: SavedMachineRegistry = serde_json::from_str(MACHINES).unwrap();
    let registry = registry.validated().unwrap();
    let written: serde_json::Value = serde_json::from_str(MACHINES).unwrap();
    assert_eq!(serde_json::to_value(&registry).unwrap(), written);
    let keys: Vec<_> = (registry.machines.iter())
        .map(|m| {
            let source =
                CatalogSource::saved(&m.ssh_target, m.expected_environment_id.clone()).unwrap();
            assert!(source.is_remote() && source.may_change());
            (source.machine_key(), source.written_machine().unwrap())
        })
        .collect();
    assert_eq!(
        keys,
        [
            (
                "ssh:dev@build.invalid|22222222-2222-4222-8222-222222222222".to_owned(),
                "ssh:dev@build.invalid".to_owned()
            ),
            ("ssh:user@[::1]|".to_owned(), "ssh:user@[::1]".to_owned()),
        ]
    );
}

/// The kept view state names machines by id and environment, never by the way
/// to them, so it stays as it is.
#[test]
fn a_released_view_state_reads_and_writes_as_before() {
    let state: FleetClientState = serde_json::from_str(FLEET_VIEW).unwrap();
    let state = state.validated().unwrap();
    let written: serde_json::Value = serde_json::from_str(FLEET_VIEW).unwrap();
    assert_eq!(serde_json::to_value(&state).unwrap(), written);
    let registry: SavedMachineRegistry = serde_json::from_str(MACHINES).unwrap();
    assert_eq!(state.catalog[0].route_id, registry.machines[0].id);
    assert!(!FLEET_VIEW.contains("ssh:"));
}

#[test]
fn a_way_the_app_does_not_know_is_an_error_and_never_ssh_or_this_mac() {
    // A newer app's record: a kind of way beside the address, or instead of it.
    for (key, value) in [("route", "direct"), ("kind", "ssh")] {
        let mut file: serde_json::Value = serde_json::from_str(MACHINES).unwrap();
        file["machines"][0][key] = value.into();
        assert!(serde_json::from_value::<SavedMachineRegistry>(file.clone()).is_err());
        let machine = file["machines"][0].as_object_mut().unwrap();
        machine.remove("sshTarget");
        assert!(serde_json::from_value::<SavedMachineRegistry>(file).is_err());
    }
    let mut file: serde_json::Value = serde_json::from_str(MACHINES).unwrap();
    file["version"] = 2.into();
    let newer: SavedMachineRegistry = serde_json::from_value(file).unwrap();
    assert!(matches!(newer.validated(), Err(Error::ResourceFormat)));
    for address in [
        "",
        "local",
        "direct:build.invalid",
        "https://build.invalid",
        "test:build",
        "build.invalid:4111",
        "/Users/dev/daemon.json",
        "-oProxyCommand=true",
    ] {
        let mut file: serde_json::Value = serde_json::from_str(MACHINES).unwrap();
        file["machines"][0]["sshTarget"] = address.into();
        let registry: SavedMachineRegistry = serde_json::from_value(file).unwrap();
        if address == "local" {
            // An SSH config may name a machine so; it is still another machine.
            assert!(CatalogSource::saved(address, None).unwrap().is_remote());
            continue;
        }
        assert!(registry.validated().is_err(), "{address:?}");
        assert!(CatalogSource::saved(address, None).is_err(), "{address:?}");
    }
}

#[test]
fn only_this_mac_is_not_remote_and_only_a_full_grant_may_change() {
    let mac = CatalogSource::Local(PathBuf::from("/nowhere/daemon.json"));
    assert!(!mac.is_remote() && mac.may_change());
    assert_eq!(mac.written_machine(), None);
    for way in [ssh("box.invalid"), Route::stand_in("box.invalid", 1, "{}")] {
        for (grant, may) in [
            (Grant::Full, true),
            (Grant::ReadOnly, false),
            (Grant::Unknown, false),
        ] {
            let source = CatalogSource::granted(way.clone(), None, grant);
            assert!(source.is_remote(), "{way:?}");
            assert_eq!(source.may_change(), may, "{way:?} {grant:?}");
        }
    }
    assert!(CatalogSource::remote(ssh("box.invalid"), None).may_change());
    let unasked = CatalogSource::remote(Route::stand_in("box.invalid", 1, "{}"), None);
    assert!(!unasked.may_change(), "nobody asked that daemon");
}

/// A machine reached over two kinds of way is two machines to this app.
#[test]
fn two_kinds_of_way_never_share_a_key() {
    let keys = |way| {
        let source = CatalogSource::remote(way, None);
        (source.machine_key(), source.written_machine().unwrap())
    };
    let (ssh, ssh_written) = keys(ssh("box"));
    let (other, other_written) = keys(Route::stand_in("box", 1, "{}"));
    assert_ne!(ssh, other);
    assert_ne!(ssh_written, other_written);
    assert_eq!(ssh, "ssh:box|");
}

/// One machine's proof, connection or refusal says nothing about the machine
/// of the same name over another kind of way.
#[test]
fn two_kinds_of_way_with_the_same_address_share_nothing() {
    let name = format!("m{}", uuid::Uuid::new_v4().simple());
    let ways = || (ssh(&name), Route::stand_in(&name, 1, "{}"));
    let (over_ssh, other) = ways();
    assert_eq!(over_ssh.address(), other.address());
    let one = "11111111-1111-4111-8111-111111111111";
    let two = "22222222-2222-4222-8222-222222222222";
    // What they proved, also for a source made later.
    let first = CatalogSource::remote(over_ssh.clone(), None);
    assert!(first.machine_answers_fixture(one));
    let second = CatalogSource::remote(other.clone(), None);
    assert_eq!(second.proven_machine(), None);
    assert!(second.machine_answers_fixture(two));
    let (ssh_again, other_again) = ways();
    let proven = |way| CatalogSource::remote(way, None).proven_machine();
    assert_eq!(proven(ssh_again).as_deref(), Some(one));
    assert_eq!(proven(other_again).as_deref(), Some(two));
    // The connection.
    let (CatalogSource::Remote(first), CatalogSource::Remote(second)) = (&first, &second) else {
        unreachable!()
    };
    assert!(!std::sync::Arc::ptr_eq(&first.route(), &second.route()));
    // The refusal. Other tests let every parked machine try again.
    let _alone =
        (crate::tmux_ssh::TIMEOUTS.lock()).unwrap_or_else(std::sync::PoisonError::into_inner);
    let _ = other.unsettled();
    assert!(!super::super::machine_parked(&name));
    let _ = over_ssh.unsettled();
    assert!(super::super::machine_parked(&name));
}

#[test]
fn another_way_reaches_its_daemon_and_refuses_a_different_one() {
    let one = "11111111-1111-4111-8111-111111111111";
    let source = CatalogSource::remote(stand_in(one), None);
    source.discover(&Default::default()).unwrap();
    assert_eq!(source.proven_machine().as_deref(), Some(one));
    let pinned = CatalogSource::remote(
        stand_in("22222222-2222-4222-8222-222222222222"),
        Some("33333333-3333-4333-8333-333333333333".into()),
    );
    let error = pinned.discover(&Default::default()).err().unwrap();
    assert!(error.answered_as_another_machine(), "{error}");
}

#[test]
fn only_a_named_other_machine_answered_as_another() {
    let remote = |error: DiscoveryError| Error::Remote(Box::new(TransportError::Discovery(error)));
    let other = DiscoveryError::OtherMachine(Some("another".into()));
    assert!(remote(other).answered_as_another_machine());
    let environment = DiscoveryError::Descriptor(crate::tmux_ssh::Error::Environment);
    assert!(remote(environment).answered_as_another_machine());
    assert!(!remote(DiscoveryError::OtherMachine(None)).answered_as_another_machine());
    assert!(!remote(DiscoveryError::Unsettled).answered_as_another_machine());
    assert!(!Error::ResourceFormat.answered_as_another_machine());
}

#[test]
fn an_upload_never_asks_a_machine_that_grants_no_change() {
    for grant in [Grant::ReadOnly, Grant::Unknown] {
        // Nothing listens there: any request would be another error.
        let way = Route::stand_in("read-only", 1, "{}");
        let source = CatalogSource::granted(way, None, grant);
        let refused = upload_bytes(&source, b"bytes", None);
        assert!(matches!(refused, Err(UploadError::ReadOnly)), "{refused:?}");
    }
}
