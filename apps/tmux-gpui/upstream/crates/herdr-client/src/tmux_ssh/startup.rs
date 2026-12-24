//! Why a daemon didn't start (#936). It says so in plain text, before its
//! logger runs, and plain text in a log file may be anything: only these lines
//! are known, whole, and what is shown is this file's own text. A port, a
//! Node.js version and an error code are all it takes from the log.
use regex::Regex;
use std::sync::LazyLock;

/// A line from start to end, and what a person reads instead: `{}` is what
/// the groups caught, in order. `startup_tests.rs` checks the daemon's source
/// for the words.
const KNOWN: [(&str, &str); 7] = [
    (
        "Port (PORT) is already in use",
        "Port {} is already in use on that machine, so Tmux IDE couldn't start there. Stop what uses the port, then start Tmux IDE there again.",
    ),
    (
        "Invalid daemon port: (PORT)",
        "Tmux IDE couldn't start on that machine: {} is not a valid port. Choose one from 1 to 65535, then start it there again.",
    ),
    (
        "Failed to bind daemon on port (PORT)",
        "Tmux IDE couldn't open port {} on that machine. Check that it may use that port, then start it there again.",
    ),
    (
        r"Canonical daemon (?:metadata (?:at .+ is [a-z-]+\. (?:Permission recovery refused: .+\. )?Its owner is not proven dead, so another daemon will not be started\.|is [a-z-]+: .+\. Refusing to start another owner\.|changed while stale state was being removed)|claim is invalid: .+)",
        "Tmux IDE couldn't start on that machine because of a problem with its details file. Run tmux-ide doctor there.",
    ),
    (
        "Matching supervisor reservation (?:is required(?: before startup)?|required before startup; run daemon reserve-supervisor <id> in this namespace first\\.)",
        "Tmux IDE couldn't start on that machine because its service isn't set up right. Run tmux-ide daemon service status there.",
    ),
    (
        r"tmux-ide needs Node\.js ([0-9]{1,3}) or newer; this is Node\.js ([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})\.",
        "Tmux IDE couldn't start on that machine: it needs Node.js {} or newer and found {}. Update Node.js there, then start it again.",
    ),
    // Node.js itself gave up. Its own codes all start with ERR_, which keeps
    // out a key that happens to be made of capitals and digits.
    (
        r"(?:Type|Range|Syntax|Reference)?Error \[(ERR_[A-Z0-9_]{1,44})\]: .+",
        "Tmux IDE stopped on that machine with the error {}. Update or reinstall it there, then start it again.",
    ),
];
static LINES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    KNOWN
        .iter()
        .filter_map(|(line, text)| {
            let line = line.replace("PORT", "[0-9]{1,5}");
            Some((Regex::new(&format!("^(?:{line})$")).ok()?, *text))
        })
        .collect()
});

/// What to show for `line`, if it is a startup error the daemon prints.
pub(super) fn line(line: &str) -> Option<String> {
    LINES.iter().find_map(|(known, text)| {
        let caught = known.captures(line)?;
        Some(
            caught
                .iter()
                .skip(1)
                .flatten()
                .fold((*text).to_owned(), |text, part| {
                    text.replacen("{}", part.as_str(), 1)
                }),
        )
    })
}

#[cfg(test)]
#[path = "startup_tests.rs"]
mod tests;
