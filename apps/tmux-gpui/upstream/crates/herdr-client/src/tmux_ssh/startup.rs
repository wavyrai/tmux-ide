//! Why a daemon didn't start (#936). It says so in plain text, before its
//! logger runs, and plain text in a log file may be anything: only these lines
//! are known, whole, and what is shown is this file's own text. A port, a
//! Node.js version and an error code are all it takes from the log. The lines
//! have no time, so one tells of the last start only while it ends the log.
use regex::Regex;
use std::sync::LazyLock;

/// Whether the lines after a start error are still part of it.
type Rest = fn(&[&str]) -> bool;
/// A line from start to end, what a person reads instead (`{}` is what the
/// groups caught, in order), and what else the daemon prints with it.
/// `startup_tests.rs` checks the daemon's source for the words.
const KNOWN: [(&str, &str, Rest); 7] = [
    (
        "Port (PORT) is already in use",
        "Port {} is already in use on that machine, so Tmux IDE couldn't start there. Stop what uses the port, then start Tmux IDE there again.",
        |rest| rest.is_empty(),
    ),
    (
        "Invalid daemon port: (PORT)",
        "Tmux IDE couldn't start on that machine: {} is not a valid port. Choose one from 1 to 65535, then start it there again.",
        |rest| rest.is_empty(),
    ),
    (
        "Failed to bind daemon on port (PORT)",
        "Tmux IDE couldn't open port {} on that machine. Check that it may use that port, then start it there again.",
        |rest| rest.is_empty(),
    ),
    (
        r"Canonical daemon (?:metadata (?:at .+ is [a-z-]+\. (?:Permission recovery refused: .+\. )?Its owner is not proven dead, so another daemon will not be started\.|is [a-z-]+: .+\. Refusing to start another owner\.|changed while stale state was being removed)|claim is invalid: .+)",
        "Tmux IDE couldn't start on that machine because of a problem with its details file. Run tmux-ide doctor there.",
        |rest| rest.is_empty(),
    ),
    (
        "Matching supervisor reservation (?:is required(?: before startup)?|required before startup; run daemon reserve-supervisor <id> in this namespace first\\.)",
        "Tmux IDE couldn't start on that machine because its service isn't set up right. Run tmux-ide daemon service status there.",
        |rest| rest.is_empty(),
    ),
    (
        r"tmux-ide needs Node\.js ([0-9]{1,3}) or newer; this is Node\.js ([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})\.",
        "Tmux IDE couldn't start on that machine: it needs Node.js {} or newer and found {}. Update Node.js there, then start it again.",
        |rest| rest.is_empty() || rest == ADVICE,
    ),
    // Node.js itself gave up. Its own codes all start with ERR_, which keeps
    // out a key that happens to be made of capitals and digits.
    (
        r"(?:Type|Range|Syntax|Reference)?Error \[(ERR_[A-Z0-9_]{1,44})\]: .+",
        "Tmux IDE stopped on that machine with the error {}. Update or reinstall it there, then start it again.",
        trace,
    ),
];
/// What the daemon prints after "tmux-ide needs Node.js".
const ADVICE: [&str; 2] = [
    "Upgrade Node.js, or use the installer, which brings its own runtime:",
    "  curl -fsSL https://tmux-ide.com/install.sh | sh",
];
/// What Node.js prints after an error that ends it: where it came from, its
/// fields between braces, and its own version. All of it is optional.
fn trace(rest: &[&str]) -> bool {
    let rest = match rest.split_last() {
        Some((last, before)) if last.starts_with("Node.js v") => before,
        _ => rest,
    };
    let frames = rest
        .iter()
        .take_while(|line| line.starts_with("    at "))
        .count();
    let (frames, fields) = rest.split_at(frames);
    match fields.split_last() {
        None => true,
        Some((end, fields)) => {
            frames.last().is_some_and(|line| line.ends_with(" {"))
                && *end == "}"
                && fields.iter().all(|line| line.starts_with("  "))
        }
    }
}
static LINES: LazyLock<Vec<(Regex, &'static str, Rest)>> = LazyLock::new(|| {
    KNOWN
        .iter()
        .filter_map(|(line, text, rest)| {
            let line = line.replace("PORT", "[0-9]{1,5}");
            Some((Regex::new(&format!("^(?:{line})$")).ok()?, *text, *rest))
        })
        .collect()
});

/// What to show for `line`, if it is a startup error the daemon prints.
pub(super) fn line(line: &str) -> Option<String> {
    known(line).map(|(text, _)| text)
}
/// What to show for the startup error that ends a log of these `lines`, none
/// of them blank. With anything after it, it is an older start's.
pub(super) fn last(lines: &[&str]) -> Option<String> {
    let ends = |at: usize| {
        let (text, rest) = known(lines.get(at)?)?;
        Some(rest(lines.get(at + 1..)?).then_some(text))
    };
    (0..lines.len()).rev().find_map(ends).flatten()
}
fn known(line: &str) -> Option<(String, Rest)> {
    LINES.iter().find_map(|(known, text, rest)| {
        let caught = known.captures(line)?;
        let caught = caught.iter().skip(1).flatten();
        let text = caught.fold((*text).to_owned(), |text, part| {
            text.replacen("{}", part.as_str(), 1)
        });
        Some((text, *rest))
    })
}

#[cfg(test)]
#[path = "startup_tests.rs"]
mod tests;
