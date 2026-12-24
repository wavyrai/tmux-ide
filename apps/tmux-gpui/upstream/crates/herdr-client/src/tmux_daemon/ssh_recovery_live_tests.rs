//! Real ssh against the owned private sshd (#935, #936): run by
//! `bridge/manual/native-ssh-recovery.mjs`, whose ssh wrapper logs each start.
#![allow(clippy::unwrap_used)]
use super::*;
use crate::tmux_ssh::SshTarget;
use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

fn harness() {
    assert_eq!(
        std::env::var("TMUX_IDE_TEST_OWNED_SSH").as_deref(),
        Ok("private-fixture")
    );
}
/// The started ssh processes: pid and whether it is a forward.
fn started() -> Vec<(i32, bool)> {
    let log = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SSH_LOG").unwrap());
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .map(|line| {
            let (pid, kind) = line.split_once(' ').unwrap();
            (pid.parse().unwrap(), kind == "forward")
        })
        .collect()
}
fn source(alias: &str) -> CatalogSource {
    CatalogSource::remote(SshTarget::parse(alias).unwrap(), None)
}
fn connect(source: &CatalogSource) -> Result<(), Error> {
    source
        .discover(&Arc::new(AtomicBool::new(false)))
        .map(|_| ())
}

#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_refused_key_or_host_parks_until_retried() {
    harness();
    for (alias, refusal) in [
        ("wrong-key", SshRefusal::SignIn),
        ("wrong-host", SshRefusal::HostKey),
    ] {
        let before = started().len();
        let source = source(alias);
        let error = connect(&source).unwrap_err();
        assert_eq!(error.ssh_refusal(), Some(refusal), "{error:?}");
        assert!(error.ssh_said().is_some());
        assert_eq!(started().len(), before + 1);
        // Another lane or window of the app, and the same one again.
        for source in [
            &source,
            &CatalogSource::remote(SshTarget::parse(alias).unwrap(), None),
        ] {
            assert_eq!(connect(source).unwrap_err().ssh_refusal(), Some(refusal));
        }
        assert_eq!(started().len(), before + 1, "{alias}: ssh ran again");
        retry_parked_machines();
        assert!(connect(&source).is_err());
        assert_eq!(started().len(), before + 2, "{alias}: Retry ran no ssh");
    }
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_dropped_link_connects_again() {
    harness();
    let source = source("target");
    connect(&source).unwrap();
    let forward = |log: &[(i32, bool)]| log.iter().filter(|(_, f)| *f).map(|(p, _)| *p).next_back();
    let first = forward(&started()).unwrap();
    rustix::process::kill_process(
        rustix::process::Pid::from_raw(first).unwrap(),
        rustix::process::Signal::KILL,
    )
    .unwrap();
    // The app asks again after its backoff.
    let mut tries = 0;
    loop {
        std::thread::sleep(crate::backoff::spread(Duration::from_millis(250)));
        if forward(&started()) != Some(first) && connect(&source).is_ok() {
            break;
        }
        let _ = connect(&source);
        tries += 1;
        assert!(tries < 20, "the link never came back");
    }
}
/// The notice of a connection that must fail, printed for the run's reader.
fn notice(target: &str) -> String {
    let error = connect(&source(target)).unwrap_err();
    let notice = error.ssh_notice().unwrap();
    eprintln!("{error:?}\n{notice}");
    let token = std::env::var("TMUX_IDE_TEST_TOKEN").unwrap();
    assert!(!notice.contains(&token) && !format!("{error:?}").contains(&token));
    notice
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_stopped_daemon_shows_the_end_of_its_log() {
    harness();
    assert_eq!(
        notice("target"),
        "The end of the log on that machine:\naccepted [redacted]\nError: port 4111 is taken"
    );
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_dead_daemon_with_a_record_shows_both_sides() {
    harness();
    assert_eq!(
        notice("target"),
        "SSH said:\nchannel 1: open failed: connect failed: Connection refused\n\
         The end of the log on that machine:\naccepted [redacted]\nError: port 4111 is taken"
    );
}
