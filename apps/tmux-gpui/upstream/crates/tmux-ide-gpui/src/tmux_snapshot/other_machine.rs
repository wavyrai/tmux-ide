//! A different machine answered where a saved one did before (#937). Nothing
//! the app does by itself, and no refresh or retry, takes it: only "Use this
//! machine", beside the text that says so, and only the machine meant there.
use super::{SnapshotView, browser, browser_ui::Selection};
use gpui::{Context, Window};

pub(super) const USE: &str = "Use this machine";

/// The machine that answered in place of the one Home shows.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct OtherMachine {
    /// Home's machine: its id and its name in the app.
    pub machine: String,
    pub label: String,
    /// What the machine that answered proves to be. No person reads it, and
    /// no other machine is taken for it.
    pub environment: String,
}
/// What a card's "Use this machine" takes.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum Use {
    /// The machine that answered for the one Home shows.
    Home(OtherMachine),
    /// The one a background machine's row speaks of, by its token.
    Row(String),
}
/// What the card says of the saved machine `label`.
pub(super) fn words(label: &str) -> String {
    format!(
        "SSH for “{}” now leads to a different machine than before. It may be a different computer. Check it before you use it.",
        crate::notifications::safe_text(label, 80)
    )
}

impl SnapshotView {
    pub(super) fn use_machine(
        &mut self,
        request: u64,
        chosen: &Use,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match chosen {
            // Only while the window still says so: another answer since is
            // another question.
            Use::Home(other) => {
                if self.home_action_current(request)
                    && self.browser_state.other_machine.as_ref() == Some(other)
                {
                    self.select(Selection::UseMachine(other.clone()), window, cx);
                }
            }
            Use::Row(token) => self.use_fleet_machine(request, token, cx),
        }
    }
    fn use_fleet_machine(&mut self, request: u64, token: &str, cx: &mut Context<Self>) {
        let offered = self.browser_state.fleet.as_ref().is_some_and(|fleet| {
            fleet
                .groups
                .iter()
                .any(|group| group.accept.as_deref() == Some(token))
        });
        if request != self.browser_request || !offered {
            return;
        }
        if let Some(sender) = &self.browser_commands {
            // A full queue takes nothing: the button stays for another click.
            let _ = sender.try_send(browser::Command::FleetUseMachine {
                request,
                accept: token.into(),
            });
        }
        cx.notify();
    }
}

#[cfg(test)]
#[path = "other_machine_tests.rs"]
mod tests;
