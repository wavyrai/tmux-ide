//! Text from another machine (ssh's stderr, a daemon's log) made safe to show
//! and copy: no credentials, no control characters. The rules follow the
//! daemon's own logger (`packages/daemon/src/lib/log-sanitize.ts`), and also
//! drop any long run of token characters, whatever its name.
use regex::{Captures, Regex};
use std::sync::LazyLock;

const REDACTED: &str = "[redacted]";
/// Names of secrets a person chose: several words, with spaces, are one.
const PHRASE: &str = r"(?:secret|passw|passphrase|passcode|pass_|pass\b|pwd|pw\b)";
/// A key whose value is a secret, for any name that holds one of these words.
const NAME: &str = r"[a-z0-9_-]*(?:PHRASE|token|auth|cookie|api[-_]?key|credential|capability|private[-_]?key|bearer|ticket|lease|signature)[a-z0-9_-]*";
/// Between a name and its value: `:`, `=`, and other languages' `:=`, `=>`.
const IS: &str = r#"(?:\\*["'])?\s*(?::=|=>|[:=])\s*"#;
/// What stands before such a value: `key=`, `"key": ` (also inside a JSON
/// string), `--key `, `"--key", `.
const KEY: &str =
    r#"(?:NAMEIS|--[a-z-]*(?:token|secret|pass|auth|key)[a-z-]*(?:\\*["']\s*,\s*|\s+|=))"#;
/// Rules in order: what to find and what replaces it. All ignore case.
const RULES: [(&str, &str); 15] = [
    // `https://user:password@host`
    (r#"\b([a-z][a-z0-9+.-]*://)[^/\s"']+@"#, "$1[redacted]@"),
    // A list or a call may hold anything, nested: gone to the end.
    (r"(KEY)[a-z0-9_:!.]*[\[({].*", "$1[redacted]"),
    // A header is a secret to its end: more cookies, a scheme's parameters.
    (
        r"((?:[a-z0-9_-]*(?:authorization|cookie)[a-z0-9_-]*|x-NAME)\s*[:=]\s*)\S.*",
        "$1[redacted]",
    ),
    // A query: whatever its keys are called.
    (r#"([?&][a-z0-9_.\[\]-]+=)[^&#\s"']*"#, "$1[redacted]"),
    // A quoted value, to its closing quote or the end of the line: plain,
    // inside a JSON string (where `\"` closes and `\\\"` does not), deeper.
    (r#"(KEY")(?:[^"\\]|\\.)*"#, "$1[redacted]"),
    (r"(KEY')[^']*", "$1[redacted]"),
    (
        r#"(KEY\\["'])(?:[^"'\\]|\\\\(?:\\["'])?|\\[^"'\\])*"#,
        "$1[redacted]",
    ),
    (r#"(KEY\\{2,}["']).*"#, "$1[redacted]"),
    // A bare one: a password has no end but the line's, any other is one word,
    // after its scheme if it has one.
    (
        r#"([a-z0-9_-]*PHRASE[a-z0-9_-]*IS)>*[^\s"'\\>].*"#,
        "$1[redacted]",
    ),
    (
        r#"(KEY)(?:(?:bearer|basic|digest|negotiate|ntlm|token)\s+)?>*[^\s,;"'}&\\>][^\s,;"'}&\\]*"#,
        "$1[redacted]",
    ),
    (r#"\b(bearer)\s+[^\s"',;]+"#, "$1 [redacted]"),
    (r#"\b(basic)\s+[^\s"',;]{4,}"#, "$1 [redacted]"),
    // `curl -u user:password`
    (
        r#"((?:^|[\s"'])(?:-u|--(?:proxy-)?user)(?:\s+|=|\\*["']\s*,\s*))(?:\\*"[^"]*"?|\\*'[^']*'?|[^\s,]+)"#,
        "$1[redacted]",
    ),
    (r"((?:^|\s)-u)[^\s:=]+:\S+", "$1[redacted]"),
    // Tokens that say what they are, however short.
    (
        r"(?-i:\b(?:xox[a-z]-|xapp-|gh[a-z]_|github_pat_|glpat-|sk-ant-|sk-proj-|[sprk]k_(?:live|test)_|AKIA|ASIA|AIza|eyJ)[A-Za-z0-9._-]{4,})",
        REDACTED,
    ),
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
            .map(|(find, put)| {
                let find = [("KEY", KEY), ("NAME", NAME), ("PHRASE", PHRASE), ("IS", IS)]
                    .iter()
                    .fold((*find).to_owned(), |find, (name, is)| {
                        find.replace(name, is)
                    });
                Some((Regex::new(&format!("(?i){find}")).ok()?, *put))
            })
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
    let mut text = visible(&patterns.escapes.replace_all(text, ""));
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
/// `text` without control characters or those that show nothing.
pub(super) fn visible(text: &str) -> String {
    text.chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control() && !invisible(*c))
        .collect()
}
/// Characters that show nothing or reorder what does show.
fn invisible(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

#[cfg(test)]
#[path = "redact_tests.rs"]
mod tests;
