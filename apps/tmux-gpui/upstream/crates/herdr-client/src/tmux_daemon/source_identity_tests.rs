//! Whose tunnel a source rides (#937): only one opened to the machine ssh
//! names now, and never silently one to a daemon that proves another machine.
#![allow(clippy::unwrap_used)]
use super::tests::{described, proving, serve, serving_as};
use super::*;
use crate::tmux_ssh::{DiscoveryError, SshTarget, TransportError, fake};
use std::{os::unix::fs::PermissionsExt, path::PathBuf, sync::PoisonError};

/// An ssh that answers `ssh -G` from a file per name. It connects to nothing,
/// so the tests put a tunnel where a connection would; `serving` changes that.
struct Names(PathBuf);
impl Names {
    fn new() -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tmux-ide-names-{id}"));
        std::fs::create_dir(&root).unwrap();
        let program = root.join("ssh");
        std::fs::write(
            &program,
            r#"#!/bin/sh
root=$(dirname "$0")
if [ "$1" = -G ]; then
  echo "$3" >> "$root/calls"
  if [ -e "$root/slow" ]; then sleep "$(cat "$root/slow")"; fi
  if [ -e "$root/moves" ]; then
    echo "user me"; echo "hostname $(wc -l < "$root/calls" | tr -d ' ')-$3"; echo "port 22"; exit
  fi
  cat "$root/$3"
  # The config changes as soon as this answer is out.
  if [ -e "$root/$3.next" ]; then mv "$root/$3.next" "$root/$3"; fi
  exit
fi
[ -e "$root/daemon" ] || exit 255
forward=
for word in "$@"; do
  if [ -n "$forward" ]; then echo "$word" | cut -d: -f2 >> "$root/forwards"; exec sleep 60; fi
  if [ "$word" = -L ]; then forward=1; fi
done
cat "$root/daemon"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&program, PermissionsExt::from_mode(0o700)).unwrap();
        fake::set(Some(program));
        Self(root)
    }
    fn id(&self) -> String {
        self.0.file_name().unwrap().to_str().unwrap().to_owned()
    }
    /// `~/.ssh/config` says `name` is `host`.
    fn lead(&self, name: &str, host: &str) {
        std::fs::write(
            self.0.join(format!("{name}-{}", self.id())),
            format!("user me\nhostname {host}-{}\nport 22\n", self.id()),
        )
        .unwrap();
    }
    fn source(&self, name: &str) -> CatalogSource {
        let target = SshTarget::parse(&format!("{name}-{}", self.id())).unwrap();
        CatalogSource::remote(target, None)
    }
    fn calls(&self) -> usize {
        self.count("calls")
    }
    fn count(&self, file: &str) -> usize {
        std::fs::read_to_string(self.0.join(file))
            .unwrap_or_default()
            .lines()
            .count()
    }
    /// From here on it does connect: every forward leads to one daemon, which
    /// this thread's own server plays.
    fn serving(&self) {
        let identity = proving(Some(FIRST));
        std::fs::write(self.0.join("daemon"), described(identity.clone())).unwrap();
        let root = self.0.clone();
        std::thread::spawn(move || {
            let mut served = 0;
            while root.exists() {
                let ports = std::fs::read_to_string(root.join("forwards")).unwrap_or_default();
                for port in ports.lines().skip(served) {
                    served += 1;
                    let listener = std::net::TcpListener::bind(format!("127.0.0.1:{port}"));
                    let identity = identity.clone();
                    std::thread::spawn(move || serve(&listener.unwrap(), &identity));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
    }
}
impl Drop for Names {
    fn drop(&mut self) {
        fake::set(None);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn slot(source: &CatalogSource) -> SharedRoute {
    match source {
        CatalogSource::Remote(source) => source.route(),
        CatalogSource::Local(_) => panic!("a local source"),
    }
}
fn discover(source: &CatalogSource) -> Result<uuid::Uuid, Error> {
    match source.discover(&Arc::new(AtomicBool::new(false)))? {
        Owner::Remote(route) => Ok(route.generation()),
        Owner::Local(_) => panic!("a local owner"),
    }
}
/// Stands in for a connection `source` opened, to the machine `environment`.
fn open(source: &CatalogSource, environment: Option<&str>) -> uuid::Uuid {
    // Its ssh can't connect; it does choose where the tunnel goes.
    assert!(discover(source).is_err());
    let route = serving_as(environment);
    let generation = route.generation();
    *slot(source).lock().unwrap() = Some(route);
    generation
}
fn drop_link(source: &CatalogSource) {
    slot(source).lock().unwrap().as_ref().unwrap().retire();
}
const FIRST: &str = "1f0e4a52-6f0a-4f7e-9d3f-0d6a3c1b7e11";
const SECOND: &str = "2f0e4a52-6f0a-4f7e-9d3f-0d6a3c1b7e22";
const THIRD: &str = "3f0e4a52-6f0a-4f7e-9d3f-0d6a3c1b7e33";
fn another_machine<T>(result: &Result<T, Error>) -> bool {
    let Err(Error::Remote(error)) = result else {
        return false;
    };
    matches!(
        error.cause(),
        TransportError::Discovery(DiscoveryError::OtherMachine(_))
    )
}

/// The review of 9d30f1c16: `box` and `spark` are one machine, the config
/// moves `box`, and its link drops. The background retry, with no reset,
/// opened the new machine's tunnel where `spark` found it.
#[test]
fn a_name_that_moved_never_opens_its_tunnel_where_the_old_machine_is_shared() {
    let names = Names::new();
    names.lead("box", "one");
    names.lead("spark", "one");
    let (moved, spark) = (names.source("box"), names.source("spark"));
    let first = open(&moved, None);
    assert_eq!(discover(&spark).unwrap(), first, "two forwards");
    names.lead("box", "two");
    drop_link(&moved);
    let second = open(&moved, None);
    assert_ne!(
        discover(&spark).ok(),
        Some(second),
        "spark rides the tunnel box opened to another machine"
    );
    assert_eq!(discover(&moved).unwrap(), second);
    // A window opened now follows the name too.
    assert_eq!(discover(&names.source("box")).unwrap(), second);
    // The old machine's tunnel comes back for `spark` alone.
    let third = open(&spark, None);
    assert_eq!(discover(&moved).unwrap(), second);
    assert_eq!(discover(&names.source("spark")).unwrap(), third);
}
/// A tunnel in use costs no ssh; a refresh asks once where the name leads.
#[test]
fn only_a_refresh_or_another_tunnel_asks_ssh_again() {
    let names = Names::new();
    names.lead("spark", "one");
    let spark = names.source("spark");
    let first = open(&spark, None);
    assert_eq!(discover(&spark).unwrap(), first);
    let asked = names.calls();
    assert_eq!(discover(&spark).unwrap(), first);
    assert_eq!(names.calls(), asked);
    spark.reset(None).unwrap();
    for _ in 0..2 {
        assert_eq!(discover(&spark).unwrap(), first);
        assert_eq!(names.calls(), asked + 1);
    }
    // ssh no longer says: the tunnel in use stays, a new one is its own.
    std::fs::remove_file(names.0.join(format!("spark-{}", names.id()))).unwrap();
    spark.reset(None).unwrap();
    assert_eq!(discover(&spark).unwrap(), first);
    assert!(discover(&names.source("spark")).is_err());
}
/// `spark` reconnects first; the moved name must not follow it there.
#[test]
fn a_name_that_moved_does_not_join_the_old_machines_new_tunnel() {
    let names = Names::new();
    names.lead("box", "one");
    names.lead("spark", "one");
    let (moved, spark) = (names.source("box"), names.source("spark"));
    let first = open(&spark, None);
    assert_eq!(discover(&moved).unwrap(), first);
    names.lead("box", "two");
    drop_link(&spark);
    let second = open(&spark, None);
    assert_ne!(discover(&moved).ok(), Some(second));
}
/// Nor does a name that ssh says nothing about any more.
#[test]
fn a_name_without_an_answer_does_not_join_a_tunnel_it_never_used() {
    let names = Names::new();
    names.lead("box", "one");
    names.lead("spark", "one");
    let (silent, spark) = (names.source("box"), names.source("spark"));
    let first = open(&spark, None);
    assert_eq!(discover(&silent).unwrap(), first);
    std::fs::remove_file(names.0.join(format!("box-{}", names.id()))).unwrap();
    assert_eq!(discover(&silent).unwrap(), first, "it used this one");
    drop_link(&spark);
    let second = open(&spark, None);
    assert_ne!(discover(&silent).ok(), Some(second));
}
/// Whatever ssh's config said, a source that proved one machine never rides
/// another's tunnel until a person says so.
#[test]
fn a_tunnel_to_a_daemon_that_proves_another_machine_is_refused() {
    let names = Names::new();
    names.lead("spark", "one");
    let spark = names.source("spark");
    let first = open(&spark, Some(FIRST));
    assert_eq!(discover(&spark).unwrap(), first);
    for other in [Some(SECOND), None] {
        drop_link(&spark);
        open(&spark, other);
        assert!(another_machine(&discover(&spark)), "{other:?}");
        spark.reset(None).unwrap();
        assert!(another_machine(&discover(&spark)), "a reset let it through");
        // Nor does a new window or a new try of the sidebar.
        assert!(another_machine(&discover(&names.source("spark"))));
    }
    drop_link(&spark);
    let back = open(&spark, Some(FIRST));
    assert_eq!(discover(&spark).unwrap(), back);
    // There is no machine to accept while none was refused.
    assert!(!spark.accept_machine(SECOND));
    drop_link(&spark);
    let other = open(&spark, Some(SECOND));
    let second_window = names.source("spark");
    let refused = discover(&spark);
    assert_eq!(refused.as_ref().unwrap_err().other_machine(), Some(SECOND));
    assert!(another_machine(&refused));
    // A person read that, and uses it.
    assert!(!spark.accept_machine(THIRD), "nobody read of this one");
    assert!(another_machine(&discover(&spark)));
    assert!(spark.accept_machine(SECOND));
    assert_eq!(discover(&spark).unwrap(), other);
    // Only for the window they said it in, and for new ones.
    assert!(another_machine(&discover(&second_window)));
    assert_eq!(discover(&names.source("spark")).unwrap(), other);
}
/// The machine a person accepts is the one they read of. By the time they
/// choose, yet another one may answer: that one is news again.
#[test]
fn accepting_one_machine_does_not_accept_the_next() {
    let names = Names::new();
    names.lead("spark", "one");
    let spark = names.source("spark");
    open(&spark, Some(FIRST));
    discover(&spark).unwrap();
    drop_link(&spark);
    open(&spark, Some(SECOND));
    assert!(another_machine(&discover(&spark)));
    assert!(spark.accept_machine(SECOND));
    drop_link(&spark);
    open(&spark, Some(THIRD));
    let refused = discover(&spark);
    assert_eq!(refused.as_ref().unwrap_err().other_machine(), Some(THIRD));
    // The first message is out of date: its button does nothing now.
    assert!(!spark.accept_machine(SECOND));
    assert!(another_machine(&discover(&spark)));
    // A machine that proves nothing can't be told apart: there is no accepting it.
    drop_link(&spark);
    open(&spark, None);
    let unproven = discover(&spark);
    assert!(another_machine(&unproven));
    assert_eq!(unproven.unwrap_err().other_machine(), None);
    assert!(!spark.accept_machine(THIRD));
}
/// A name that moves while its tunnel opens: that tunnel leads to the old
/// machine, so it goes and one to the new machine opens. (Without the second
/// question to ssh, the first tunnel stays in use under the old name.)
#[test]
fn a_name_that_moves_while_its_tunnel_opens_gets_another_tunnel() {
    let names = Names::new();
    names.serving();
    names.lead("spark", "two");
    let config = names.0.join(format!("spark-{}", names.id()));
    std::fs::rename(&config, config.with_extension("next")).unwrap();
    names.lead("spark", "one");
    let spark = names.source("spark");
    let tunnel = discover(&spark).unwrap();
    assert_eq!(names.count("forwards"), 2);
    // It is filed under the machine the name leads to now.
    names.lead("other", "two");
    assert_eq!(discover(&names.source("other")).unwrap(), tunnel);
    assert_eq!(names.count("forwards"), 2);
}
/// A `Match exec` that answers differently each time: 52 connections in 15 s
/// before the attempt ran out of time.
#[test]
fn a_name_that_never_stays_put_ends_the_attempt_and_says_so() {
    let _alone = (crate::tmux_ssh::TIMEOUTS.lock()).unwrap_or_else(PoisonError::into_inner);
    let names = Names::new();
    names.serving();
    std::fs::write(names.0.join("moves"), "").unwrap();
    let spark = names.source("spark");
    let started = Instant::now();
    let error = discover(&spark).err().unwrap();
    assert!(
        names.count("forwards") <= 2,
        "{} tunnels in {:?}",
        names.count("forwards"),
        started.elapsed()
    );
    let Error::Remote(error) = error else {
        panic!("{error}");
    };
    assert!(
        matches!(
            error.cause(),
            TransportError::Discovery(DiscoveryError::Unsettled)
        ),
        "{error:?}"
    );
}
/// The review of c03371b73: such a name cost a live Home about 3,000
/// connections an hour. Whoever asks, there is one new attempt for a wake, a
/// network change, a return to the app or a person, and none between them.
#[test]
fn a_name_that_never_stays_put_is_left_alone_until_something_changed() {
    let _alone = (crate::tmux_ssh::TIMEOUTS.lock()).unwrap_or_else(PoisonError::into_inner);
    let names = Names::new();
    names.serving();
    std::fs::write(names.0.join("moves"), "").unwrap();
    let (home, row) = (names.source("spark"), names.source("spark"));
    let unsettled = |source: &CatalogSource| {
        let Err(Error::Remote(error)) = discover(source) else {
            return false;
        };
        matches!(
            error.cause(),
            TransportError::Discovery(DiscoveryError::Unsettled)
        )
    };
    let mut opened = 0;
    let events: [fn(); 4] = [
        || {},
        || crate::tmux_daemon::retry_sign_ins_once(Duration::ZERO),
        || crate::tmux_daemon::retry_sign_ins_once(Duration::ZERO),
        crate::tmux_daemon::retry_parked_machines,
    ];
    for event in events {
        event();
        opened += OPENINGS;
        for _ in 0..5 {
            assert!(unsettled(&home) && unsettled(&row));
            home.reset(None).unwrap();
            assert_eq!(names.count("forwards"), opened);
        }
    }
    // The next try finds a name that stays put: it is free again.
    std::fs::remove_file(names.0.join("moves")).unwrap();
    names.lead("spark", "one");
    assert!(unsettled(&home));
    crate::tmux_daemon::retry_sign_ins_once(Duration::ZERO);
    assert_eq!(discover(&home).unwrap(), discover(&row).unwrap());
    drop_link(&home);
    assert!(discover(&home).is_ok());
}
/// A refresh asks ssh where the name leads now. Going away before ssh says so
/// leaves that open: the old tunnel is not used unasked.
#[test]
fn a_refresh_cut_short_still_asks_ssh_the_next_time() {
    let names = Names::new();
    names.lead("spark", "one");
    let spark = names.source("spark");
    let first = open(&spark, None);
    assert_eq!(discover(&spark).unwrap(), first);
    names.lead("spark", "two");
    spark.reset(None).unwrap();
    std::fs::write(names.0.join("slow"), "1").unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let away = cancelled.clone();
    let person = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(200));
        away.store(true, Ordering::Release);
    });
    assert!(matches!(spark.discover(&cancelled), Err(Error::Retired)));
    person.join().unwrap();
    std::fs::remove_file(names.0.join("slow")).unwrap();
    assert_ne!(
        discover(&spark).ok(),
        Some(first),
        "the old machine's tunnel, though the name leads elsewhere"
    );
}
/// An ssh that ran out of time is not asked on every try, but a refresh asks,
/// and so does any other connect of a person.
#[test]
fn a_person_who_connects_asks_an_ssh_that_ran_out_of_time_again() {
    let _alone = (crate::tmux_ssh::TIMEOUTS.lock()).unwrap_or_else(PoisonError::into_inner);
    let asks: [fn(&CatalogSource); 2] = [
        |source| source.reset(None).unwrap(),
        |_| crate::tmux_daemon::retry_parked_machines(),
    ];
    for ask in asks {
        let names = Names::new();
        names.lead("spark", "one");
        std::fs::write(names.0.join("slow"), "5").unwrap();
        fake::wait_long(false);
        let spark = names.source("spark");
        for _ in 0..2 {
            assert!(discover(&spark).is_err());
            assert_eq!(names.calls(), 1);
        }
        std::fs::remove_file(names.0.join("slow")).unwrap();
        fake::wait_long(true);
        ask(&spark);
        assert!(discover(&spark).is_err());
        assert_eq!(names.calls(), 2);
    }
}
