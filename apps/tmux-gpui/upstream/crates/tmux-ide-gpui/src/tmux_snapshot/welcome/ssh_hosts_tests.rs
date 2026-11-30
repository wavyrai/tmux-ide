//! The Machines step's Host suggestions from fixture SSH configs, never the
//! user's own.
#![allow(clippy::unwrap_used)]
use super::*;
use std::fs;

fn dir(config: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("config"), config).unwrap();
    dir
}
fn read(dir: &tempfile::TempDir) -> Vec<String> {
    hosts(dir.path(), dir.path())
}

#[test]
fn literal_host_names_in_order_once_each() {
    let dir = dir("# mine\n\
         Host spark\n  HostName 192.168.178.12\n  User thijs\n\
         Host build-1 build-2 # two at once\n\
         host=lowercase\n\
         HOST \"quoted\"\n\
         Host spark\n\
         \tHost  tabbed\n");
    assert_eq!(
        read(&dir),
        [
            "spark",
            "build-1",
            "build-2",
            "lowercase",
            "quoted",
            "tabbed"
        ]
    );
}

#[test]
fn patterns_negations_tokens_and_match_blocks_are_left_out() {
    let dir = dir("Host *\n  ServerAliveInterval 30\n\
         Host *.lan web? !bastion %h db\n\
         Match host jump exec \"true\"\n  ProxyCommand nc %h %p\n\
         Host -oProxyCommand=evil user@host a/b $(id)\n\
         Host ok\n");
    assert_eq!(read(&dir), ["db", "ok"]);
}

/// Include follows files and globs, relative to ~/.ssh, and a loop or a
/// missing file ends quietly. Nothing is run: a ProxyCommand is only text.
#[test]
fn includes_are_followed_once_and_loops_end() {
    let dir = dir("Include config.d/*\nInclude missing\nInclude ~/.ssh/loop\nHost after\n");
    fs::create_dir(dir.path().join("config.d")).unwrap();
    fs::write(dir.path().join("config.d/b"), "Host b\n").unwrap();
    fs::write(
        dir.path().join("config.d/a"),
        "Host a\nProxyCommand touch ran\n",
    )
    .unwrap();
    fs::write(
        dir.path().join("loop"),
        "Host looped\nInclude loop\nInclude config\n",
    )
    .unwrap();
    // `~` is the home given, so `~/.ssh/loop` is this fixture's.
    let home = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(dir.path(), home.path().join(".ssh")).unwrap();
    assert_eq!(
        hosts(dir.path(), home.path()),
        ["a", "b", "looped", "after"]
    );
    assert!(!dir.path().join("ran").exists());
}

#[test]
fn at_most_eight_and_a_missing_or_huge_config_gives_none() {
    let many: String = (0..20).map(|i| format!("Host h{i}\n")).collect();
    assert_eq!(read(&dir(&many)).len(), MAX);
    let empty = tempfile::tempdir().unwrap();
    assert!(read(&empty).is_empty());
    let huge = format!("{}Host late\n", "#".repeat(LIMIT as usize));
    assert!(read(&dir(&huge)).is_empty());
}

/// A name the add field refuses is left out: a leading `-` (an ssh option)
/// or more than 255 bytes.
#[test]
fn option_like_and_overlong_names_are_left_out() {
    let long = "a".repeat(256);
    assert_eq!(read(&dir(&format!("Host -oFoo {long} ok\n"))), ["ok"]);
}

/// A file of `LIMIT` bytes is read; one byte more and the whole file is
/// skipped, the Host before the cut too.
#[test]
fn a_file_over_the_limit_is_skipped_whole() {
    let fit = format!("Host early\n{}", "#".repeat(LIMIT as usize - 11));
    assert_eq!(fit.len() as u64, LIMIT);
    assert_eq!(read(&dir(&fit)), ["early"]);
    assert!(read(&dir(&format!("{fit}#"))).is_empty());
}

/// Includes are followed eight deep and no deeper.
#[test]
fn includes_stop_at_depth_eight() {
    let dir = dir("Include d1\n");
    for n in 1..=9 {
        let host = match n {
            8 => "Host eight\n",
            9 => "Host nine\n",
            _ => "",
        };
        let next = format!("{host}Include d{}\n", n + 1);
        fs::write(dir.path().join(format!("d{n}")), next).unwrap();
    }
    assert_eq!(read(&dir), ["eight"]);
}

/// At most 64 files are read in all, the config included.
#[test]
fn at_most_sixty_four_files_are_read() {
    let dir = dir("Include many/*\nInclude last\n");
    fs::create_dir(dir.path().join("many")).unwrap();
    for n in 0..70 {
        fs::write(dir.path().join(format!("many/f{n:02}")), "").unwrap();
    }
    fs::write(dir.path().join("last"), "Host last\n").unwrap();
    assert!(read(&dir).is_empty());
}

/// A glob's matches are sorted before the cap, so which files are read
/// does not depend on the directory's order.
#[test]
fn a_glob_reads_its_first_matches_by_name() {
    let dir = dir("Include many/*\n");
    fs::create_dir(dir.path().join("many")).unwrap();
    for n in (0..70).rev() {
        fs::write(dir.path().join(format!("many/f{n:02}")), "").unwrap();
    }
    fs::write(dir.path().join("many/a"), "Host first\n").unwrap();
    assert_eq!(read(&dir), ["first"]);
}

/// A file included twice is read once.
#[test]
fn each_file_is_read_once() {
    let dir = dir("Include loop\nInclude other\n");
    fs::write(dir.path().join("loop"), "Include loop\nInclude loop\n").unwrap();
    fs::write(dir.path().join("other"), "Host other\n").unwrap();
    assert_eq!(read(&dir), ["other"]);
}

/// Only regular files are read: a FIFO would block the reader for ever.
#[test]
fn a_fifo_is_not_read() {
    let dir = dir("Include fifo\nHost after\n");
    let made = std::process::Command::new("/usr/bin/mkfifo")
        .arg(dir.path().join("fifo"))
        .status()
        .unwrap();
    assert!(made.success());
    let path = dir.path().to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(hosts(&path, &path)));
    let got = rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the FIFO was opened");
    assert_eq!(got, ["after"]);
}

/// A glob does not match dotfiles.
#[test]
fn a_glob_skips_dotfiles() {
    let dir = dir("Include config.d/*\n");
    fs::create_dir(dir.path().join("config.d")).unwrap();
    fs::write(dir.path().join("config.d/.hidden"), "Host hidden\n").unwrap();
    fs::write(dir.path().join("config.d/shown"), "Host shown\n").unwrap();
    assert_eq!(read(&dir), ["shown"]);
}
