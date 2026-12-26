//! Real ssh against the owned private sshd (#935, #936, #937): run by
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
/// The started ssh processes that connect: pid and whether it is a forward.
fn started() -> Vec<(i32, bool)> {
    let log = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SSH_LOG").unwrap());
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .map(|line| line.split_once(' ').unwrap())
        .filter(|(_, kind)| *kind != "resolve")
        .map(|(pid, kind)| (pid.parse().unwrap(), kind == "forward"))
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
        // A wake: one try for the sign-in, none for the host key.
        retry_sign_ins_once(Duration::ZERO);
        let tried = before + 1 + usize::from(refusal == SshRefusal::SignIn);
        for _ in 0..2 {
            assert!(connect(&source).is_err());
            assert_eq!(started().len(), tried, "{alias}: after a wake");
        }
        retry_parked_machines();
        assert!(connect(&source).is_err());
        assert_eq!(started().len(), tried + 1, "{alias}: Retry ran no ssh");
    }
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_dropped_link_connects_again() {
    harness();
    let source = source("target");
    connect(&source).unwrap();
    drop_link_and_reconnect(&source);
}
/// Kills the newest forward and asks again, as the app does after its backoff,
/// until `source` has another one.
fn drop_link_and_reconnect(source: &CatalogSource) {
    let forward = |log: &[(i32, bool)]| log.iter().filter(|(_, f)| *f).map(|(p, _)| *p).next_back();
    let first = forward(&started()).unwrap();
    rustix::process::kill_process(
        rustix::process::Pid::from_raw(first).unwrap(),
        rustix::process::Signal::KILL,
    )
    .unwrap();
    let mut tries = 0;
    loop {
        std::thread::sleep(crate::backoff::spread(Duration::from_millis(250)));
        if forward(&started()) != Some(first) && connect(source).is_ok() {
            break;
        }
        let _ = connect(source);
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
    assert_eq!(notice("target"), LOG);
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_dead_daemon_with_a_record_shows_both_sides() {
    harness();
    assert_eq!(
        notice("target"),
        format!("SSH said:\nchannel 1: open failed: connect failed: Connection refused\n{LOG}")
    );
}
/// What is shown of the log the harness writes: its own lines, and only a fixed message.
const LOG: &str = "The end of the log on that machine:\n\
    2026-10-25T02:03:04Z warn daemon-lifecycle\n\
    2026-10-25T02:03:04Z error daemon-lifecycle: stop missed the signal deadline; exiting anyway\n\
    The log on that machine may say why. Read it there: ~/.tmux-ide/service.stderr.log or ~/.tmux-ide/service.stdout.log";
fn forwards() -> usize {
    started().iter().filter(|(_, forward)| *forward).count()
}
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn two_spellings_of_one_machine_open_one_forward() {
    harness();
    let (one, other) = (source("target"), source("same-machine"));
    connect(&one).unwrap();
    connect(&other).unwrap();
    assert_eq!(forwards(), 1);
    // The first one ends; the other still has the machine.
    one.shutdown().unwrap();
    connect(&other).unwrap();
    assert_eq!(forwards(), 1);
}
/// Edits ssh's config: `moved` now leads to another host.
fn move_name() {
    let path = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SSH_CONFIG").unwrap());
    let config = std::fs::read_to_string(&path).unwrap();
    let (before, moved) = config.split_once("Host moved\n").unwrap();
    let port = moved
        .lines()
        .find_map(|line| line.strip_prefix(" Port "))
        .unwrap();
    let moved = moved.replacen(
        "HostName 127.0.0.1",
        &format!("HostName localhost\n HostKeyAlias [127.0.0.1]:{port}"),
        1,
    );
    std::fs::write(&path, format!("{before}Host moved\n{moved}")).unwrap();
}
/// #1016: the name leads somewhere else after an edit of ~/.ssh/config.
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_refresh_follows_a_name_that_moved_and_keeps_one_that_did_not() {
    harness();
    let source = source("moved");
    let discover = || source.discover(&Arc::new(AtomicBool::new(false))).unwrap();
    let owner = discover();
    source.reset(Some(&owner)).unwrap();
    let owner = discover();
    assert_eq!(forwards(), 1, "a healthy tunnel was replaced");
    move_name();
    source.reset(Some(&owner)).unwrap();
    drop(owner);
    discover();
    assert_eq!(forwards(), 2, "still on the old machine's tunnel");
}
/// The review of 9d30f1c16: the background retry of a name that moved opened
/// the new machine's tunnel where the old machine's other name found it.
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_retry_of_a_name_that_moved_leaves_the_old_machine_to_its_other_name() {
    harness();
    let (moved, stays) = (source("moved"), source("target"));
    connect(&moved).unwrap();
    connect(&stays).unwrap();
    assert_eq!(forwards(), 1);
    move_name();
    drop_link_and_reconnect(&moved);
    assert_eq!(forwards(), 2);
    connect(&stays).unwrap();
    assert_eq!(forwards(), 3, "still on the tunnel to the other machine");
}
/// The config changes after ssh said where the name leads and before the
/// tunnel is up: nobody can tell which machine it reached, so it goes.
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_name_that_moves_while_its_tunnel_opens_opens_another() {
    harness();
    let source = source("moved");
    std::thread::scope(|scope| {
        let connected = scope.spawn(|| connect(&source));
        while forwards() == 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        move_name();
        connected.join().unwrap().unwrap();
    });
    assert_eq!(forwards(), 2, "kept a tunnel opened under the old name");
    connect(&source).unwrap();
    assert_eq!(forwards(), 2);
}
/// Round 2 of the review: a `Match exec` whose answer changes each time
/// opened 52 connections in 15 s.
#[test]
#[ignore = "requires the owned sshd harness native-ssh-recovery.mjs"]
fn a_name_that_never_stays_put_ends_the_attempt() {
    harness();
    let config = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_SSH_CONFIG").unwrap());
    let turn = config.with_extension("turn").display().to_string();
    let names = std::fs::read_to_string(&config).unwrap();
    let port = names
        .lines()
        .find_map(|line| line.strip_prefix(" Port "))
        .unwrap();
    // Two names of this host, turn by turn.
    let rule = format!(
        "Match originalhost moved exec \"if [ -e '{turn}' ]; then rm '{turn}'; else touch '{turn}'; false; fi\"\n HostName localhost\n HostKeyAlias [127.0.0.1]:{port}\nMatch all\n"
    );
    std::fs::write(&config, format!("{rule}{names}")).unwrap();
    let asked = source("moved");
    let first =
        crate::tmux_ssh::machine(&SshTarget::parse("moved").unwrap(), &AtomicBool::new(false));
    let second =
        crate::tmux_ssh::machine(&SshTarget::parse("moved").unwrap(), &AtomicBool::new(false));
    assert!(first.is_some() && second.is_some() && first != second);
    let result = connect(&asked);
    // Two tunnels, each after one look for the daemon.
    assert_eq!(started().len(), 4, "{result:?}");
    let Err(Error::Remote(error)) = result else {
        panic!("{result:?}");
    };
    assert!(
        matches!(
            error.cause(),
            crate::tmux_ssh::TransportError::Discovery(crate::tmux_ssh::DiscoveryError::Unsettled)
        ),
        "{error:?}"
    );
    // Then no ssh connects until something changed, and then for one attempt.
    let stopped_at = |connections: usize| {
        for _ in 0..3 {
            let error = connect(&asked).unwrap_err();
            assert_eq!(error.ssh_refusal(), Some(SshRefusal::Unsettled));
            assert_eq!(started().len(), connections);
        }
    };
    stopped_at(4);
    retry_sign_ins_once(Duration::ZERO);
    assert!(connect(&asked).is_err());
    stopped_at(8);
}
