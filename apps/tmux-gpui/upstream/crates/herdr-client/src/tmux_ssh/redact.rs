//! Text from another machine (ssh's stderr, a daemon's log) made safe to show
//! and copy: no credentials, no control characters. The rules follow the
//! daemon's own logger (`packages/daemon/src/lib/log-sanitize.ts`), and also
//! drop any long run of token characters, whatever its name.
use regex::{Captures, Regex};
use std::sync::LazyLock;

const REDACTED: &str = "[redacted]";
/// Rules in order: what to find and what replaces it.
const RULES: [(&str, &str); 4] = [
    (r#"(?i)\b([a-z][a-z0-9+.-]*://)[^/\s"']+@"#, "$1[redacted]@"),
    // `key=value`, `"key": "value"` (also inside a JSON string) and
    // `--key value`, for any key whose name holds a secret's.
    (
        r#"(?i)([a-z0-9_-]*(?:token|secret|passw|passphrase|authorization|cookie|api[-_]?key|credential|capability|private[-_]?key|ticket|lease|signature)[a-z0-9_-]*[\\"']*\s*[:=]\s*[\\"']*)(?:(?:bearer|basic)\s+)?[^\s,;"'}&\\]+"#,
        "$1[redacted]",
    ),
    (
        r#"(?i)(--[a-z-]*(?:token|secret|passw|passphrase|key)[a-z-]*\s+)[^\s-][^\s]*"#,
        "$1[redacted]",
    ),
    (r#"(?i)\b(bearer|basic)\s+[^\s"',;]{4,}"#, "$1 [redacted]"),
];
/// Escape sequences, whole: one inside a credential must not hide it.
const ESCAPES: &str = r"\x1b(?:\[[0-?]*[ -/]*[@-~]?|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[^\[\]])?";
/// Token characters this long are a credential until proven a UUID. The
/// daemon's own token has 43.
const LONG_RUN: &str = r"[A-Za-z0-9_-]{32,}";

struct Patterns {
    escapes: Regex,
    rules: Vec<(Regex, &'static str)>,
    long_run: Regex,
}
static PATTERNS: LazyLock<Option<Patterns>> = LazyLock::new(|| {
    Some(Patterns {
        escapes: Regex::new(ESCAPES).ok()?,
        rules: RULES
            .iter()
            .map(|(find, put)| Some((Regex::new(find).ok()?, *put)))
            .collect::<Option<_>>()?,
        long_run: Regex::new(LONG_RUN).ok()?,
    })
});

/// One line without control characters, escape sequences or credentials.
/// `known` are secrets to drop wherever they stand.
pub(super) fn line(text: &str, known: &[&str]) -> String {
    let Some(patterns) = PATTERNS.as_ref() else {
        return REDACTED.into();
    };
    let mut text: String = patterns
        .escapes
        .replace_all(text, "")
        .chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control() && !invisible(*c))
        .collect();
    for secret in known.iter().filter(|secret| !secret.is_empty()) {
        text = text.replace(secret, REDACTED);
    }
    for (find, put) in &patterns.rules {
        text = find.replace_all(&text, *put).into_owned();
    }
    patterns
        .long_run
        .replace_all(&text, |run: &Captures<'_>| {
            let run = &run[0];
            let uuid = run.len() == 36 && uuid::Uuid::parse_str(run).is_ok();
            let rule = !run.contains(|c: char| c.is_ascii_alphanumeric());
            if uuid || rule { run } else { REDACTED }.to_owned()
        })
        .into_owned()
}
/// Characters that show nothing or reorder what does show.
fn invisible(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

#[cfg(test)]
#[path = "redact_tests.rs"]
mod tests;
