//! The rule of #1055: only the route module knows how another machine is
//! reached. Elsewhere, code that reads the SSH destination takes "no SSH" for
//! "this Mac" and acts on the wrong machine. Ask `CatalogSource::is_remote`
//! and `may_change` instead.
//!
//! It reads Rust tokens, so comments don't count, and skips tests.
#![allow(clippy::unwrap_used)]
use crate::lattice::source::{app_files, crate_files, test_item_end};
use core::prelude::v1::test;
use proc_macro2::{TokenStream, TokenTree};
use std::{collections::BTreeMap, path::Path};

/// Who may, how often exactly, and why. A smaller count is fixed here too.
const ALLOWED: [(&str, usize, &str); 18] = [
    // The way itself.
    ("client/tmux_daemon/route.rs", 11, "the route module"),
    (
        "client/tmux_daemon/source.rs",
        2,
        "`ssh_target`, for the SSH tests only",
    ),
    (
        "client/tmux_daemon/parked.rs",
        1,
        "a person's Retry asks every address anew",
    ),
    // The saved address, as the text a person wrote.
    (
        "client/tmux_daemon/machines.rs",
        6,
        "the saved-machines file",
    ),
    (
        "client/tmux_daemon/machine_add.rs",
        5,
        "adds a machine to that file",
    ),
    (
        "client/tmux_daemon/fleet_registry.rs",
        1,
        "hands it to `CatalogSource::saved`",
    ),
    (
        "app/tmux_snapshot/browser_native_local_machines.rs",
        7,
        "the list, and `CatalogSource::saved`",
    ),
    (
        "app/tmux_snapshot/browser_native_local_commands.rs",
        2,
        "the change a person typed",
    ),
    ("app/tmux_snapshot/browser_machines.rs", 3, "the list"),
    (
        "app/tmux_snapshot/browser_commands.rs",
        1,
        "connect to a typed address",
    ),
    (
        "app/tmux_snapshot/browser_select.rs",
        2,
        "connect to a typed address",
    ),
    ("app/tmux_snapshot/picker.rs", 1, "checks a typed address"),
    (
        "app/tmux_snapshot/picker/machine_edit.rs",
        6,
        "shows and edits it",
    ),
    (
        "app/tmux_snapshot/picker/capture.rs",
        1,
        "a machine for a capture",
    ),
    ("app/tmux_snapshot/picker/machine_remove.rs", 3, "shows it"),
    ("app/tmux_snapshot/picker/saved_machines.rs", 4, "shows it"),
    ("app/tmux_snapshot/welcome/guide_machines.rs", 9, "shows it"),
    // The words for what ssh said.
    (
        "app/tmux_snapshot/browser_fleet/diagnostic.rs",
        1,
        "chooses words for an error",
    ),
];

/// What of `tmux_ssh` reaches a machine. Its errors and identity checks don't.
const REACHES: [&str; 6] = [
    "machine",
    "ask_again",
    "discover",
    "discovery_command",
    "tunnel_command",
    "Tunnel",
];
/// Whether a literal names the SSH way: the kind before an address, the kind
/// itself, or the saved address as JSON names it.
fn names_ssh(literal: &str) -> bool {
    let text = literal.replace('\\', "");
    ["ssh:", "\"ssh\"", "sshTarget"]
        .iter()
        .any(|part| text.contains(part))
}

/// The lines of each file that name the SSH way.
fn uses(files: &[(String, TokenStream)]) -> BTreeMap<String, Vec<usize>> {
    let mut found = BTreeMap::new();
    for (file, tokens) in files {
        let mut lines = Vec::new();
        read(file.starts_with("app/"), tokens.clone(), &mut lines);
        if !lines.is_empty() {
            found.insert(file.clone(), lines);
        }
    }
    found
}
fn read(app: bool, tokens: TokenStream, lines: &mut Vec<usize>) {
    let trees: Vec<_> = tokens.into_iter().collect();
    // The path `owner::name` that ends at `at`.
    let path = |at: usize, owner: &str, name: &str| {
        at >= 3
            && matches!(&trees[at], TokenTree::Ident(word) if word == name)
            && matches!(&trees[at - 1], TokenTree::Punct(mark) if mark.as_char() == ':')
            && matches!(&trees[at - 3], TokenTree::Ident(word) if word == owner)
    };
    let word = |at: usize, name: &str| matches!(trees.get(at), Some(TokenTree::Ident(word)) if word == name);
    // A new name would hide every later use.
    let renamed = |at: usize| word(at + 1, "as");
    // `tmux_ssh::` right before `at`.
    let of_ssh = |at: usize| at >= 3 && path_mark(&trees, at) && word(at - 3, "tmux_ssh");
    let mut at = 0;
    while at < trees.len() {
        if let Some(end) = test_item_end(&trees, at) {
            at = end;
            continue;
        }
        let names = match &trees[at] {
            TokenTree::Group(group) => {
                if of_ssh(at) {
                    imported(group.stream(), lines);
                }
                read(app, group.stream(), lines);
                false
            }
            TokenTree::Ident(word) => {
                word == "SshTarget"
                    || word == "ssh_target"
                    // The app has no business with ssh; the client's streams
                    // and sockets do run through its transport.
                    || (app && word == "tmux_ssh")
                    || path(at, "CatalogSource", "Remote")
                    || (of_ssh(at) && REACHES.iter().any(|name| word == name))
                    || path(at, "RemoteTransport", "connect")
                    || ((word == "tmux_ssh" || word == "RemoteTransport") && renamed(at))
            }
            // `/// text` reads as `#[doc = "text"]`.
            TokenTree::Literal(text) => {
                !(at == 2 && word(0, "doc")) && names_ssh(&text.to_string())
            }
            TokenTree::Punct(mark) => mark.as_char() == '*' && of_ssh(at),
        };
        if names {
            lines.push(trees[at].span().start().line);
        }
        at += 1;
    }
}

fn path_mark(trees: &[TokenTree], at: usize) -> bool {
    [at - 1, at - 2]
        .iter()
        .all(|at| matches!(&trees[*at], TokenTree::Punct(mark) if mark.as_char() == ':'))
}
/// What `tmux_ssh::{…}` brings in that reaches a machine, or hides that it does.
fn imported(tokens: TokenStream, lines: &mut Vec<usize>) {
    let trees: Vec<_> = tokens.into_iter().collect();
    let is_as = |at: Option<usize>| {
        let tree = at.and_then(|at| trees.get(at));
        matches!(tree, Some(TokenTree::Ident(word)) if word == "as")
    };
    for (at, tree) in trees.iter().enumerate() {
        let reaches = match tree {
            TokenTree::Ident(word) => {
                // After `as` it is only a local name.
                (REACHES.iter().any(|name| word == name) && !is_as(at.checked_sub(1)))
                    || (word == "self" && is_as(Some(at + 1)))
            }
            TokenTree::Punct(mark) => mark.as_char() == '*',
            _ => false,
        };
        if reaches {
            lines.push(tree.span().start().line);
        }
    }
}

fn sources() -> Vec<(String, TokenStream)> {
    let client = Path::new(env!("CARGO_MANIFEST_DIR")).join("../herdr-client/src");
    let named = |place: &'static str| move |(file, tokens)| (format!("{place}/{file}"), tokens);
    let mut files: Vec<_> = app_files().into_iter().map(named("app")).collect();
    files.extend(
        crate_files(&client, &["lib.rs"])
            .into_iter()
            // What speaks ssh, behind the route module.
            .filter(|(file, _)| !file.starts_with("tmux_ssh"))
            .map(named("client")),
    );
    files
}

#[test]
fn only_the_route_module_knows_how_a_machine_is_reached() {
    let files = sources();
    // The scan did read both crates.
    for file in [
        "app/tmux_snapshot/pane_upload.rs",
        "client/tmux_daemon/upload.rs",
    ] {
        assert!(files.iter().any(|(name, _)| name == file), "{file}");
    }
    let mut wrong = Vec::new();
    let mut found = uses(&files);
    for (file, count, why) in ALLOWED {
        let lines = found.remove(file).unwrap_or_default();
        if lines.len() != count {
            wrong.push(format!(
                "{file} ({why}): {count} allowed, found at lines {lines:?}"
            ));
        }
    }
    wrong.extend(
        found
            .iter()
            .map(|(file, lines)| format!("{file}: lines {lines:?}")),
    );
    assert!(
        wrong.is_empty(),
        "Ask `CatalogSource::is_remote` or `may_change`, not how the machine is reached:\n{}",
        wrong.join("\n")
    );
}

#[test]
fn the_scan_finds_each_way_to_break_the_rule() {
    let seen = |place: &str, code: &str| {
        let file = (format!("{place}/planted.rs"), code.parse().unwrap());
        uses(&[file]).remove(&format!("{place}/planted.rs"))
    };
    for code in [
        "fn a() {\n source.ssh_target().is_some() }",
        "fn a() {\n matches!(s, CatalogSource::Remote(_)) }",
        "fn a() {\n format!(\"ssh:{}\", name) }",
        "fn a() {\n herdr_client::tmux_ssh::other() }",
        "fn a(\n target: SshTarget) {}",
        "fn a() {\n key.contains(\"|ssh:\") }",
        "fn a() {\n key.starts_with(r#\"ssh:\"#) }",
        "fn a() {\n kind == \"ssh\" }",
        "fn a() {\n text == \"{\\\"kind\\\":\\\"ssh\\\"}\" }",
        "fn a() {\n machine[\"sshTarget\"].as_str() }",
        "fn a() {\n text.contains(r#\"\"sshTarget\":\"#) }",
    ] {
        assert_eq!(seen("app", code), Some(vec![2]), "{code}");
    }
    for code in [
        "fn a() {\n tmux_ssh::machine(t, c) }",
        "fn a() {\n crate::tmux_ssh::ask_again(None) }",
        "fn a() {\n RemoteTransport::connect(t) }",
        "fn a() {\n tmux_ssh::discovery_command(t) }",
        "fn a() {\n tmux_ssh::Tunnel::open(t) }",
        "use crate::tmux_ssh::{\nmachine, DiscoveryError};",
        "use crate::tmux_ssh::{DiscoveryError,\nask_again as again};",
        "use crate::tmux_ssh::{\nself as other};",
        "use crate::tmux_ssh::{\n*};",
        "use crate::tmux_ssh::\n*;",
        "use crate::\ntmux_ssh as other;",
        "use crate::tmux_ssh::{\nRemoteTransport as Way};",
    ] {
        assert_eq!(seen("client", code), Some(vec![2]), "{code}");
    }
    for code in [
        "// source.ssh_target()\nfn a() { source.is_remote() }",
        "#[cfg(test)]\nmod tests { fn a() { source.ssh_target() } }",
        "fn a() { matches!(s, CatalogSource::Local(_)) }",
        "/// Reads `ssh:` and \"ssh\" and sshTarget.\nfn a() { \"SSH refused the sign-in\" }",
    ] {
        assert_eq!(seen("app", code), None, "{code}");
    }
    for code in [
        "use crate::tmux_ssh::{self, DiscoveryError, TunnelError as Tunnel};",
        "fn a(machine: u8) { way.machine(c); way.ask_again() }",
    ] {
        assert_eq!(seen("client", code), None, "{code}");
    }
}

/// The tests' second kind of way must not reach a build of the app.
#[test]
fn only_dev_dependencies_turn_the_test_route_on() {
    let manifest = |path: &str| -> toml::Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
        toml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    };
    let mut app = manifest("Cargo.toml");
    let dev = app
        .as_table_mut()
        .unwrap()
        .remove("dev-dependencies")
        .unwrap();
    assert!(dev.to_string().contains("test-route"));
    assert!(!app.to_string().contains("test-route"));
    let workspace = manifest("../../Cargo.toml");
    assert!(!workspace.to_string().contains("test-route"));
    // With another resolver a dev-dependency's features reach the app too.
    assert_eq!(workspace["workspace"]["resolver"].as_str(), Some("2"));
    let client = manifest("../herdr-client/Cargo.toml");
    assert!(client["features"].get("default").is_none());
}
