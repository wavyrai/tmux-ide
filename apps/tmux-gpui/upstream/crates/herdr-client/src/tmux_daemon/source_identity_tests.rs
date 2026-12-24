//! Whose tunnel a source rides (#937): only one opened to the machine ssh
//! names now, and never silently one to a daemon that proves another machine.
#![allow(clippy::unwrap_used)]
use super::tests::serving_as;
use super::*;
use crate::tmux_ssh::{DiscoveryError, SshTarget, TransportError, fake};
use std::{os::unix::fs::PermissionsExt, path::PathBuf};

/// An ssh that only answers `ssh -G`, from a file per name. It connects to
/// nothing, so the tests put a tunnel where a connection would.
struct Names(PathBuf);
impl Names {
    fn new() -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let root = std::env::temp_dir().join(format!("tmux-ide-names-{id}"));
        std::fs::create_dir(&root).unwrap();
        let program = root.join("ssh");
        std::fs::write(
            &program,
            "#!/bin/sh\n[ \"$1\" = -G ] || exit 255\nroot=$(dirname \"$0\")\necho \"$3\" >> \"$root/calls\"\ncat \"$root/$3\"\n",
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
        std::fs::read_to_string(self.0.join("calls"))
            .unwrap_or_default()
            .lines()
            .count()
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
fn another_machine<T>(result: &Result<T, Error>) -> bool {
    let Err(Error::Remote(error)) = result else {
        return false;
    };
    matches!(
        error.cause(),
        TransportError::Discovery(DiscoveryError::Descriptor(
            crate::tmux_ssh::Error::Environment
        ))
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
    // Asking again before anything was refused gives up no proof.
    spark.accept_machine();
    drop_link(&spark);
    let other = open(&spark, Some(SECOND));
    let second_window = names.source("spark");
    assert!(another_machine(&discover(&spark)));
    // A person read that, and connects anyway.
    spark.accept_machine();
    assert_eq!(discover(&spark).unwrap(), other);
    // Only for the window they said it in, and for new ones.
    assert!(another_machine(&discover(&second_window)));
}
