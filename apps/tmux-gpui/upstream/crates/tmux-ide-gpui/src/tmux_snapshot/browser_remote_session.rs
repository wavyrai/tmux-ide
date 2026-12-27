//! What Home offers for the first session on another machine (#1095).

/// Published only for the machine that Home shows, never for this Mac.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RemoteSession {
    /// The machine the session starts on, by the name the person gave it.
    pub machine: String,
    /// A click is under way; the notice says so.
    pub busy: bool,
    /// How the last click went, unless its session opened.
    pub notice: Option<String>,
    pub next: Option<Next>,
}
/// What a click may do now. The token is good for one click.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Next {
    New {
        action: String,
    },
    /// Sends the last request once more, with its id and its name.
    Again {
        action: String,
    },
}
