#![allow(clippy::unwrap_used)]
use super::*;

fn of(target: &str, config: &str) -> Option<String> {
    identity(&SshTarget::parse(target).unwrap(), config)
}
#[test]
fn spellings_of_one_account_agree_and_everything_else_differs() {
    let config = "host spark\nuser me\nhostname Spark.Local.\nport 22\nproxyjump none\n";
    let machine = of("spark", config).unwrap();
    assert_eq!(machine, "me at spark.local port 22");
    assert_eq!(
        of("me@spark.local", "user me\nhostname spark.local\nport 22\n"),
        Some(machine.clone())
    );
    for other in [
        "user you\nhostname spark.local\nport 22\n",
        "user me\nhostname spark.local\nport 2222\n",
        "user me\nhostname other.local\nport 22\n",
        "user me\nhostname spark.local\nport 22\nproxyjump gate\n",
        "user me\nhostname spark.local\nport 22\nproxycommand reach %n\n",
        "user me\nhostname spark.local\nport 22\nhostkeyalias box\n",
    ] {
        assert_ne!(of("spark", other), Some(machine.clone()), "{other}");
    }
    let by_name = "user me\nhostname x\nport 22\nproxycommand reach %n\n";
    assert_ne!(of("a", by_name), of("b", by_name));
    assert_eq!(of("spark", "user me\nport 22\n"), None);
    assert_eq!(of("spark", ""), None);
}
/// An ssh that runs `script`, and counts its starts.
struct Ssh(std::path::PathBuf);
impl Ssh {
    fn new(script: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let id = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tmux-ide-machine-{id}"));
        std::fs::create_dir(&root).unwrap();
        let program = root.join("ssh");
        std::fs::write(
            &program,
            format!("#!/bin/sh\nroot=$(dirname \"$0\")\necho run >> \"$root/calls\"\n{script}\n"),
        )
        .unwrap();
        std::fs::set_permissions(&program, PermissionsExt::from_mode(0o700)).unwrap();
        command::fake::set(Some(program));
        Self(root)
    }
    fn target(&self) -> SshTarget {
        SshTarget::parse(self.0.file_name().unwrap().to_str().unwrap()).unwrap()
    }
    fn ask(&self) -> Option<String> {
        machine(&self.target(), &AtomicBool::new(false))
    }
    fn calls(&self) -> usize {
        let calls = std::fs::read_to_string(self.0.join("calls")).unwrap_or_default();
        calls.lines().count()
    }
}
impl Drop for Ssh {
    fn drop(&mut self) {
        command::fake::set(None);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
#[test]
fn ssh_is_asked_each_time_for_its_config_may_have_changed() {
    let ssh = Ssh::new("cat \"$root/config\"");
    for host in ["one", "two"] {
        let config = format!("user me\nhostname {host}\nport 22\n");
        std::fs::write(ssh.0.join("config"), config).unwrap();
        assert_eq!(ssh.ask(), Some(format!("me at {host} port 22")));
    }
    assert_eq!(ssh.calls(), 2);
}
/// A slow `Match exec` costs a connection 2 s once, not each time.
#[test]
fn an_ssh_that_gives_no_answer_is_cut_off_and_not_asked_again_for_a_while() {
    let _alone = TIMEOUTS.lock().unwrap_or_else(PoisonError::into_inner);
    let ssh = Ssh::new("exec sleep 20");
    command::fake::wait_long(false);
    let started = Instant::now();
    assert_eq!(ssh.ask(), None);
    let took = started.elapsed();
    assert!(
        took >= Duration::from_millis(1500),
        "gave up after {took:?}"
    );
    assert!(took < Duration::from_secs(5), "waited {took:?}");
    assert_eq!(ssh.ask(), None);
    assert_eq!(ssh.calls(), 1);
}
/// Round 2 of the review: one typo in the config, and the corrected one was
/// not read for five minutes, so a refresh stayed on the old machine.
#[test]
fn an_ssh_that_failed_at_once_is_asked_again_as_soon_as_its_config_is_fixed() {
    let ssh = Ssh::new("cat \"$root/config\"");
    assert_eq!(ssh.ask(), None);
    std::fs::write(ssh.0.join("config"), "user me\n").unwrap();
    assert_eq!(ssh.ask(), None);
    std::fs::write(ssh.0.join("config"), "user me\nhostname two\nport 22\n").unwrap();
    assert_eq!(ssh.ask(), Some("me at two port 22".into()));
}
/// Going away while ssh works says nothing about ssh.
#[test]
fn a_cancelled_question_is_asked_again() {
    let ssh = Ssh::new("printf 'user me\nhostname one\nport 22\n'");
    assert_eq!(machine(&ssh.target(), &AtomicBool::new(true)), None);
    assert!(ssh.ask().is_some());
}
/// Tests never ask the real ssh, which reads its user's own config.
#[test]
fn a_test_without_its_own_ssh_gets_no_answer() {
    let target = SshTarget::parse("localhost").unwrap();
    assert_eq!(machine(&target, &AtomicBool::new(false)), None);
}
