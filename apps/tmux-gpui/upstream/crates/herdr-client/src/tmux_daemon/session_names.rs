//! The names of tmux sessions: the one the app gives a new session, and the
//! one a person reads.
//!
//! A daemon asks for a name with every session and adds a code to it: the
//! tmux session of `api` is `api-` and 20 hex digits. The code is a digest of
//! the name and the folder. The daemon finds a session by it, so the same
//! request sent twice makes one session, and two folders with the same name
//! make two. It stays in tmux; a person reads [`plain_name`].
use super::Session;
use unicode_normalization::UnicodeNormalization as _;

const CODE: usize = 20;
/// The longest slug a daemon keeps before the code.
const LONGEST: usize = 56;
const ADJECTIVES: [&str; 30] = [
    "amber", "brave", "bright", "calm", "clever", "cosmic", "curious", "daring", "eager",
    "electric", "gentle", "golden", "happy", "lively", "lucky", "merry", "nimble", "patient",
    "quiet", "rapid", "shiny", "steady", "stellar", "swift", "talented", "tidy", "vivid", "warm",
    "witty", "zesty",
];
const NOUNS: [&str; 30] = [
    "badger",
    "beacon",
    "comet",
    "condor",
    "coral",
    "dolphin",
    "falcon",
    "fern",
    "firefly",
    "gecko",
    "harbor",
    "heron",
    "jaguar",
    "lantern",
    "lemur",
    "lynx",
    "meteor",
    "nebula",
    "octopus",
    "otter",
    "panda",
    "phoenix",
    "puffin",
    "quasar",
    "raven",
    "redwood",
    "satellite",
    "sparrow",
    "toucan",
    "willow",
];

/// FNV-1a over code points, as `pane-display-name.ts` counts it.
fn index(value: &str, size: usize) -> usize {
    let hash = value.chars().fold(0x811c_9dc5_u32, |hash, c| {
        (hash ^ u32::from(c)).wrapping_mul(0x0100_0193)
    });
    hash as usize % size
}
/// The same name for the same seed as the daemon gives a pane without one.
fn memorable(seed: &str) -> String {
    let noun = index(&format!("{seed}:noun"), NOUNS.len());
    format!(
        "{}-{}",
        ADJECTIVES[index(seed, ADJECTIVES.len())],
        NOUNS[noun]
    )
}
/// A name for a session that starts in no project, such as `calm-falcon`.
pub fn memorable_session_name() -> String {
    memorable(&uuid::Uuid::new_v4().to_string())
}
/// A session's name without the daemon's code.
pub fn plain_name(name: &str) -> &str {
    let Some((plain, code)) = name.rsplit_once('-') else {
        return name;
    };
    let made = code.len() == CODE
        && (code.bytes()).all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if made && !plain.is_empty() {
        plain
    } else {
        name
    }
}
impl Session {
    /// The name a person reads. One that a person gave is shown as it is: a
    /// rename changes the session and not its workspace, which keeps the name
    /// the daemon made.
    pub fn plain_name(&self) -> &str {
        match &self.workspace_name {
            Some(made) if made != &self.session_name => &self.session_name,
            _ => plain_name(&self.session_name),
        }
    }
}
/// What a daemon makes of a name before it adds the code. A new session's name
/// is sent like this, so it reads the same before and after it is listed.
fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)) {
        for c in c.to_lowercase() {
            if c.is_ascii_alphanumeric() || c == '_' {
                out.push(c);
            } else if !out.ends_with('-') {
                out.push('-');
            }
        }
    }
    let ends = ['-', '_'];
    (out.trim_matches(ends)
        .chars()
        .take(LONGEST)
        .collect::<String>())
    .trim_end_matches(ends)
    .to_owned()
}
/// The project that `directory` is, by its name. A person's home folder and a
/// whole disk are none, and a name that a daemon would leave nothing of is
/// none either.
pub(super) fn project(directory: &str) -> Option<String> {
    let mut parts = directory.split('/').filter(|part| !part.is_empty());
    let last = parts.next_back()?;
    let parents: Vec<_> = parts.collect();
    if matches!(parents[..], ["Users" | "home"] | ["var", "home"])
        || directory.trim_end_matches('/') == "/root"
    {
        return None;
    }
    // Of `проект-2` a daemon leaves the 2, which names nothing.
    let letters = |text: &str| text.chars().any(char::is_alphabetic);
    Some(slug(last)).filter(|name| !name.is_empty() && (letters(name) || !letters(last)))
}
/// `project`, or `project-2` and on while that is taken; without a project a
/// name such as `calm-falcon`.
pub(super) fn free(project: Option<&str>, taken: impl Fn(&str) -> bool) -> String {
    match project {
        Some(name) if !taken(name) => name.to_owned(),
        Some(name) => (2..=u32::MAX)
            .map(|n| {
                let end = format!("-{n}");
                let kept: String = name.chars().take(LONGEST - end.len()).collect();
                format!("{kept}{end}")
            })
            .find(|name| !taken(name))
            .unwrap_or_else(memorable_session_name),
        None => {
            let mut name = memorable_session_name();
            // 900 names: a few tries find a free one, or a number does.
            for _ in 0..20 {
                if !taken(&name) {
                    return name;
                }
                name = memorable_session_name();
            }
            free(Some(&name), taken)
        }
    }
}

#[cfg(test)]
#[path = "session_names_tests.rs"]
mod tests;
