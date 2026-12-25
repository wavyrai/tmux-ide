#![allow(clippy::unwrap_used)]
use super::FIXED;
use regex::Regex;
use std::path::{Path, PathBuf};

fn sources(folder: &Path, found: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        if path.is_dir() {
            sources(&path, found);
        } else if name.ends_with(".ts") && !name.contains(".test.") {
            found.push(path);
        }
    }
}
/// Whether a call of the logger in `source` has exactly this message, whole:
/// a string by itself, or one of the two sides of a condition.
fn says(source: &str, component: &str, message: &str) -> bool {
    let call = format!(
        r#"\blogger\.(?:debug|info|warn|error)\(\s*"{}",\s*(?:[^,;+`]*[?:]\s*)?"{}"\s*[,:)]"#,
        regex::escape(component),
        regex::escape(message)
    );
    Regex::new(&call).unwrap().is_match(source)
}
/// A listed message is shown as it stands in the log, so the daemon must still
/// write it with nothing added.
#[test]
fn the_daemon_still_writes_each_message_with_nothing_added() {
    let daemon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../../packages/daemon/src");
    let mut files = Vec::new();
    sources(&daemon, &mut files);
    let source: String = files
        .iter()
        .map(|file| std::fs::read_to_string(file).unwrap())
        .collect();
    for (component, messages) in FIXED {
        for message in messages {
            assert!(
                says(&source, component, message),
                "the daemon no longer writes {component}: {message}"
            );
        }
    }
}
#[test]
fn a_message_that_changed_or_got_a_part_of_its_own_is_noticed() {
    for call in [
        r#"logger.warn("a", "b")"#,
        r#"logger.info("a", "b", { c })"#,
        "logger.warn(\n  \"a\",\n  kind === \"x\"\n    ? \"b\"\n    : \"c\",\n  {},\n)",
        "logger.warn(\n  \"a\",\n  kind === \"x\"\n    ? \"c\"\n    : \"b\",\n  {},\n)",
    ] {
        assert!(says(call, "a", "b"), "{call}");
    }
    for call in [
        r#"logger.warn("a", "b" + c)"#,
        r#"logger.warn("a", c + "b")"#,
        r#"logger.warn("a", `b`)"#,
        r#"logger.warn("a", "b.")"#,
        r#"logger.warn("d", "b")"#,
        r#"logger.warn("a", c, "b")"#,
        r#"console.warn("a", "b")"#,
    ] {
        assert!(!says(call, "a", "b"), "{call}");
    }
}
