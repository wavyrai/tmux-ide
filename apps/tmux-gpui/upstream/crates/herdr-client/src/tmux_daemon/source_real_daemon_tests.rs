//! The route probe and a reset against the real daemon's routes (#1012). A
//! fake can only repeat what its author believed the daemon does.
//! TMUX_IDE_TEST_ROUTE_DAEMON names a checkout with its packages installed: this
//! one, or an older release's.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_ssh::{Probe, RemoteDescriptor, RemoteTransport};
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
};

struct Daemon {
    child: Child,
    record: serde_json::Value,
}
impl Daemon {
    fn start(port: u16) -> Self {
        let repository = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../..");
        let home = std::env::temp_dir().join(format!("route-daemon-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let mut child = Command::new("node")
            .args(["--import", "tsx"])
            .arg("apps/tmux-gpui/bridge/manual/route-probe-daemon.ts")
            .arg(std::env::var("TMUX_IDE_TEST_ROUTE_DAEMON").unwrap())
            .arg(port.to_string())
            .current_dir(repository)
            .env("HOME", home)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let record = serde_json::from_str(&line).unwrap();
        Self { child, record }
    }
    fn port(&self) -> u16 {
        self.record["port"].as_u64().unwrap().try_into().unwrap()
    }
    fn route(&self) -> RemoteTransport {
        let record = serde_json::json!({"version":1,"daemon":self.record});
        let descriptor = RemoteDescriptor::parse(&serde_json::to_vec(&record).unwrap(), None);
        RemoteTransport::fixture(self.port(), descriptor.unwrap()).unwrap()
    }
}
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
#[ignore = "requires node and TMUX_IDE_TEST_ROUTE_DAEMON, a checkout with its packages installed"]
fn a_reset_keeps_a_route_to_the_real_daemon_until_it_is_replaced() {
    let daemon = Daemon::start(0);
    let source = CatalogSource::remote(
        crate::tmux_ssh::SshTarget::parse("real-daemon.invalid").unwrap(),
        None,
    );
    let CatalogSource::Remote(shared) = &source else {
        panic!("not remote")
    };
    let route = daemon.route();
    let generation = route.generation();
    *shared.route().lock().unwrap() = Some(route);
    let probe = || shared.route().lock().unwrap().as_ref().unwrap().probe();
    let kept = || {
        shared
            .route()
            .lock()
            .unwrap()
            .as_ref()
            .map(RemoteTransport::generation)
    };
    let owner = source.discover(&Arc::new(AtomicBool::new(false))).unwrap();

    assert_eq!(
        probe(),
        Probe::Answered,
        "the real daemon refused the probe"
    );
    source.reset(Some(&owner)).unwrap();
    assert_eq!(kept(), Some(generation), "a reset closed a healthy route");

    // Another daemon on the same port: a new instance and token.
    let port = daemon.port();
    drop(daemon);
    let _replacement = Daemon::start(port);
    assert_eq!(probe(), Probe::Failed, "a replaced daemon passed the probe");
    source.reset(Some(&owner)).unwrap();
    assert_eq!(kept(), None, "a reset kept the route to a replaced daemon");
    drop(owner);
    source.shutdown().unwrap();
}
