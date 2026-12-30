//! #1197: what a daemon says about itself, what it offers and its saved
//! machines, from the examples the daemon's own tests read too.
use super::*;
use crate::from_the_future::{check_reader, message};
use crate::tmux_daemon::{CatalogEventIdentity, SavedMachineRegistry};
use serde_json::Value;

const ANSWER: (&str, &str) = ("identity", "identity in an answer");
const OFFERS: (&str, &str) = ("capabilities", "every offer");

/// The app's own record of the daemon that `identity` describes.
fn record_of(identity: &Value, port: u16) -> Value {
    let mut record = identity.clone();
    let fields = record.as_object_mut().unwrap();
    fields.remove("ok");
    fields.remove("from_the_future");
    fields.insert("pid".into(), 4242.into());
    fields.insert("port".into(), port.into());
    fields.insert("bindHostname".into(), "127.0.0.1".into());
    fields.insert("authToken".into(), "example-token".into());
    record
}
/// The daemon whose `/identity` answers `identity`.
fn discovered(identity: &Value) -> Result<LocalDaemon, Error> {
    let answer = response(identity);
    let (port, worker) = peer(move || answer);
    let sandbox = Sandbox::new();
    let daemon = LocalDaemon::discover(&sandbox.record(&record_of(identity, port)));
    worker.join().unwrap();
    daemon
}
#[test]
fn a_later_daemon_proves_who_it_is() {
    check_reader(
        ("identity", "identity probe"),
        "rust",
        |identity| match discovered(identity) {
            Ok(daemon) => Some((
                daemon.instance_id().to_owned(),
                daemon.product_version().to_owned(),
                daemon.record.environment_id.clone(),
            )),
            Err(Error::Incompatible(version)) => {
                assert_eq!(identity["protocolVersion"], version);
                None
            }
            Err(error) => panic!("{error}"),
        },
    );
}
#[test]
fn an_answer_says_exactly_which_daemon_it_is_from() {
    let known = discovered(&message("identity", "identity probe")).unwrap();
    check_reader(ANSWER, "rust", |identity| {
        let event: Option<CatalogEventIdentity> = serde_json::from_value(identity.clone()).ok();
        let answer = serde_json::from_value(identity.clone()).ok();
        assert_eq!(event.is_some(), answer.is_some());
        let event = event?;
        assert!(known.machine_identity(&answer?).is_ok());
        assert_eq!(event.protocol_version, WIRE_VERSION);
        assert_eq!(identity["productVersion"], event.product_version);
        assert_eq!(identity["instanceId"], event.instance_id);
        assert_eq!(identity["startedAt"], event.started_at);
        assert_eq!(identity["environmentId"], event.environment_id.unwrap());
        Some(())
    });
}
#[test]
fn an_offer_of_a_later_daemon_is_used_or_left() {
    type Offered = fn(&[u8]) -> bool;
    let readers: [(&str, Offered); 4] = [
        ("manyPane", capability::advertises_many_pane),
        ("chatLane", chat_wire::offers_lane),
        ("remoteBridge", remote_bridge_wire::offers_clipboard),
        ("portForward", port_forward::offers_port_forward),
    ];
    for (offer, offered) in readers {
        check_reader(OFFERS, offer, |answer| {
            offered(answer.to_string().as_bytes()).then_some(())
        });
    }
}
#[test]
fn the_saved_machines_of_a_later_daemon_are_read() {
    let known = discovered(&message("identity", "identity probe")).unwrap();
    let name = ("saved-machines", "the daemon's answer");
    check_reader(name, "rust", |answer| {
        let read: Option<SavedMachineRegistry> =
            known.machine_resource(answer.to_string().as_bytes()).ok();
        // Every field of today is read: the app writes back the same list.
        if let Some(read) = &read {
            let today = &message(name.0, name.1)["registry"];
            assert_eq!(&serde_json::to_value(read).unwrap(), today);
        }
        read
    });
}
