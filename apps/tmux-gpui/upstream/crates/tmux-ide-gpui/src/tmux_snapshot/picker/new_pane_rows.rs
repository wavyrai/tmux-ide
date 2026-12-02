//! ⌘K "new" (#922): the new-pane picker's rows in the palette, with where
//! the pane goes (Right, Below or New window; Tab changes it). Choosing one
//! makes the pane and does the choice at once, without the picker.
use super::{Mode, Row, Target};
use crate::tmux_snapshot::{SnapshotView, browser, new_pane::Choice, pane_actions};
use gpui::*;
use herdr_client::tmux_daemon::ChatPlacement;

/// Where a pane made from the palette goes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Place {
    #[default]
    Right,
    Below,
    Window,
}
impl Place {
    pub(super) fn next(self) -> Self {
        match self {
            Self::Right => Self::Below,
            Self::Below => Self::Window,
            Self::Window => Self::Right,
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Right => "right",
            Self::Below => "below",
            Self::Window => "in a new window",
        }
    }
}

/// What a palette row makes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Kind {
    Terminal,
    Chat,
    AgentInTerminal,
}

/// The "New pane" rows for `query`, placed at `place`: only once the query
/// asks for something new, and only in a workspace with a pane to start from.
pub(super) fn rows(state: &browser::State, query: &str, place: Place) -> Vec<Row> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    if words.is_empty() || state.surface != browser::Surface::Workspace {
        return Vec::new();
    }
    let captured = pane_actions::Target::capture(state);
    [
        (Kind::Terminal, "terminal"),
        (Kind::Chat, "chat with an agent"),
        (Kind::AgentInTerminal, "agent in a terminal"),
    ]
    .into_iter()
    .filter(|(kind, _)| *kind != Kind::Chat || crate::tmux_snapshot::chat::new_chat::offered(state))
    .filter_map(|(kind, name)| {
        let label = format!("New pane · {name}, {} (⇥ changes where)", place.label());
        let haystack = format!("new pane {name}");
        words
            .iter()
            .all(|w| haystack.contains(w.as_str()))
            .then(|| Row {
                target: Target::NewPane {
                    captured: captured.clone(),
                    kind,
                    place,
                },
                label,
            })
    })
    .collect()
}

impl SnapshotView {
    /// Tab in ⌘K: the "New pane" rows move to the next place.
    pub(super) fn cycle_new_pane_place(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(picker) = self.picker.as_mut().filter(|p| p.mode == Mode::Navigation) else {
            return false;
        };
        picker.place = picker.place.next();
        self.refresh_picker(cx);
        true
    }

    /// A "New pane" row: make the pane where asked and do the choice.
    pub(in crate::tmux_snapshot) fn choose_palette_new_pane(
        &mut self,
        target: &pane_actions::Target,
        kind: Kind,
        place: Place,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let started = match (kind, place) {
            (Kind::Chat, place) => self.start_new_chat(
                target,
                match place {
                    Place::Right => ChatPlacement::Right,
                    Place::Below => ChatPlacement::Down,
                    Place::Window => ChatPlacement::Window,
                },
                cx,
            ),
            (Kind::Terminal, Place::Window) => self.dispatch_captured_pane_action(
                target,
                pane_actions::Action::NewWindow,
                window,
                cx,
            ),
            (Kind::AgentInTerminal, Place::Window) => self.dispatch_captured_pane_action(
                target,
                pane_actions::Action::NewAgent {
                    name: "Claude Code".into(),
                    harness: pane_actions::Harness::Claude,
                },
                window,
                cx,
            ),
            (kind, place) => {
                self.new_pane.plain = true;
                self.new_pane.then =
                    (kind == Kind::AgentInTerminal).then_some(Choice::AgentInTerminal);
                let direction = if place == Place::Right {
                    pane_actions::SplitDirection::Right
                } else {
                    pane_actions::SplitDirection::Down
                };
                let sent = self.dispatch_captured_pane_action(
                    target,
                    pane_actions::Action::Split { direction },
                    window,
                    cx,
                );
                if !sent {
                    self.new_pane.plain = false;
                    self.new_pane.then = None;
                }
                sent
            }
        };
        if started {
            self.close_picker(window, cx);
        } else if let Some(picker) = &mut self.picker {
            picker.error = Some("Action queue unavailable — cancel and reselect the pane.");
            cx.notify();
        }
    }
}
