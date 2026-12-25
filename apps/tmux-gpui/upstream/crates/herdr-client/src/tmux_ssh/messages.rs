//! What the daemon's logger says in words of its own source (#936). Any other
//! message may carry a path, a command or what another program said, so of its
//! line only the time, the level and the component show. A new message shows
//! once it is listed here; `messages_tests.rs` fails when one of these changes.

/// Each component's fixed messages.
const FIXED: [(&str, &[&str]); 9] = [
    ("auth", &["SSH signature verification failed"]),
    (
        "daemon-lifecycle",
        &[
            "could not keep the previous port; picking a free one",
            "generation could not prove its own tmux server; starting it again",
            "stop missed the signal deadline; exiting anyway",
        ],
    ),
    (
        "pane-stream",
        &[
            "admission closed",
            "input for an ended pane lifetime not delivered",
            "intent rejected",
            "pane delivery deferred",
            "pane faulted",
            "stream closed",
            "stream input authority",
            "stream open step failed; trying again",
            "stream refused",
        ],
    ),
    ("terminal-delivery", &["fault sent to client"]),
    (
        "terminal-replica",
        &["stock capture: tab positions reconstructed"],
    ),
    (
        "tmux-interaction-observer",
        &["Interaction observation gap; missing history cannot be replayed"],
    ),
    (
        "tmux-server-owners",
        &[
            "default owner retired; legacy default routes now answer 410",
            "default server probe failed at startup",
            "ended control clients a dead daemon left attached",
            "owner built",
            "owner could not be built; server stays offline",
            "owner disposed with its daemon generation",
            "owner retired; its streams were closed",
            "probe failed; healthy owner kept",
            "retirement evidence not confirmed; owner kept",
            "tmux server answers with no sessions",
            "tmux server does not answer its catalog",
        ],
    ),
    (
        "tmux-server-routes",
        &["request failed as server-unavailable"],
    ),
    (
        "websocket-heartbeat",
        &["peer answered no ping; connection dropped"],
    ),
];

/// Whether `message` holds nothing but words of the daemon's source.
pub(super) fn fixed(component: &str, message: &str) -> bool {
    FIXED
        .iter()
        .any(|(known, messages)| *known == component && messages.contains(&message))
}

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;
