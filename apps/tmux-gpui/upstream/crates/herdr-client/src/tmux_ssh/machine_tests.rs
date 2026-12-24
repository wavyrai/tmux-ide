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
#[test]
fn ssh_is_asked_once_until_a_recheck_and_a_failure_keeps_the_last_answer() {
    use std::os::unix::fs::PermissionsExt;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let root = std::env::temp_dir().join(format!("tmux-ide-machine-{id}"));
    std::fs::create_dir(&root).unwrap();
    let (program, config) = (root.join("ssh"), root.join("config"));
    std::fs::write(
        &program,
        "#!/bin/sh\necho run >> \"$(dirname \"$0\")/calls\"\ncat \"$(dirname \"$0\")/config\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&program, PermissionsExt::from_mode(0o700)).unwrap();
    let calls = || {
        std::fs::read_to_string(root.join("calls"))
            .unwrap()
            .lines()
            .count()
    };
    let write = |host: &str| {
        std::fs::write(&config, format!("user me\nhostname {host}\nport 22\n")).unwrap();
    };
    command::fake::set(Some(program));
    let target = SshTarget::parse(&format!("name-{id}")).unwrap();
    let ask = || machine(&target, &AtomicBool::new(false));
    write("one");
    let one = ask();
    assert_eq!(one.as_deref(), Some("me at one port 22"));
    write("two");
    assert_eq!(ask(), one);
    assert_eq!(calls(), 1);
    recheck(&target);
    assert_eq!(ask().as_deref(), Some("me at two port 22"));
    recheck(&target);
    std::fs::remove_file(&config).unwrap();
    assert_eq!(ask().as_deref(), Some("me at two port 22"));
    command::fake::set(None);
    std::fs::remove_dir_all(&root).unwrap();
}
