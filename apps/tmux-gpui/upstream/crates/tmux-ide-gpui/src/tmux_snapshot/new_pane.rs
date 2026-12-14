//! The new-pane picker (#922): a pane the app just split asks what it should
//! be, drawn over the new pane as a panel kind on #865's seam.
//!
//! - The split is a real tmux pane from the start; the picker only covers
//!   its shell. Every split the app sends arms the picker
//!   ([`SnapshotView::arm_new_pane`]), unless ⌥ was held or the setting is
//!   off, and the split's own receipt names the pane it marks.
//! - Terminal (Return, Esc, or leaving the pane) drops the mark and shows
//!   the shell. A command or "Agent in a terminal" drops it and types the
//!   line into that shell. Chat starts a chat in the pane itself
//!   (placement `here`); the chat's badge then claims the pane.
//! - Keys reach the picker through [`Panel::key`] while the pane is selected:
//!   it never takes the keyboard's focus from the terminal.
use super::{
    SnapshotView, browser, keys,
    pane_panel::{Claim, Host, Panel, PanelKind},
};
use crate::config::Theme;
use gpui::{prelude::*, *};
use herdr_client::tmux_daemon::ChatPlacement;
#[cfg(any(test, feature = "visual-capture"))]
use std::any::Any;
use std::collections::BTreeSet;

mod picker;
mod setting;
pub(super) use picker::{Choice, Picker, Seed};

/// The picker's panel kind, registered in `pane_panel::KINDS` after the
/// chat, whose badge wins once a chat starts in the pane.
pub(super) struct Kind;

impl PanelKind for Kind {
    fn name(&self) -> &'static str {
        "new-pane"
    }

    fn claim(&self, pane: &str, state: &browser::State) -> Option<Claim> {
        state.new_panes.contains_key(pane).then_some(Claim::Painted)
    }

    fn icon(&self, _: &str, _: &browser::State) -> &'static str {
        "icons/plus.svg"
    }

    fn open(&self, pane: &str, host: WeakEntity<SnapshotView>, cx: &mut App) -> Box<dyn Panel> {
        let pane = pane.to_owned();
        let body = cx.new(|_| Picker::new(pane.clone(), host));
        Box::new(PickerPanel { body })
    }
}

/// The picker over one pane.
pub(super) struct PickerPanel {
    body: Entity<Picker>,
}

impl PickerPanel {
    #[cfg(test)]
    pub(super) fn body_entity(&self) -> &Entity<Picker> {
        &self.body
    }
}

impl Panel for PickerPanel {
    fn kind(&self) -> &'static str {
        "new-pane"
    }

    fn sync(&mut self, state: &browser::State, theme: &Theme, cx: &mut App) -> bool {
        self.body.update(cx, |picker, _| picker.sync(state, theme))
    }

    fn body(&self) -> AnyView {
        self.body.clone().into()
    }

    fn header(&self, host: &Host, cx: &mut App) -> Option<AnyElement> {
        let ink = super::pane_chrome::header_ink(host.theme);
        let title = self.body.read(cx).title();
        Some(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(ink.text)
                .child(title)
                .into_any_element(),
        )
    }

    fn key(&mut self, event: &KeyDownEvent, _: &Host, window: &mut Window, cx: &mut App) -> bool {
        self.body
            .update(cx, |picker, cx| picker.key(event, window, cx))
    }

    fn text(&mut self, text: &str, cx: &mut App) -> bool {
        self.body.update(cx, |picker, cx| {
            let taken = picker.type_text(text);
            cx.notify();
            taken
        })
    }

    #[cfg(any(test, feature = "visual-capture"))]
    fn as_any(&self) -> &dyn Any {
        self
    }
}

/// The window's side of the picker.
#[derive(Default)]
pub(super) struct NewPanes {
    /// A split the app sent: the split outcome that was in the state when it
    /// went out (never this split's), the choice the palette made already,
    /// and where the pane goes.
    armed: Option<Armed>,
    /// The split's pane, once its receipt named it, until its stream is up
    /// on it and the split's hold has bound there.
    landing: Option<Landing>,
    /// The next split skips the picker (⌥ was held on the split itself).
    pub(super) plain: bool,
    /// The next split's pane runs this choice at once (⌘K "new").
    pub(super) then: Option<Choice>,
    /// Marked panes that have been selected: leaving one leaves its shell.
    entered: BTreeSet<String>,
    /// "Ask what a new pane should be", saved as its opposite so that a
    /// missing file means on.
    pub(super) skip: super::opaque_window::Setting,
    /// Where that setting is saved; `None` when there is no config folder.
    pub(super) skip_path: Option<std::path::PathBuf>,
    loading: bool,
}

struct Armed {
    seen: Option<uuid::Uuid>,
    then: Option<Choice>,
    place: String,
}

struct Landing {
    pane: String,
    then: Option<Choice>,
    place: String,
}

/// The line a choice types into a shell, if it types one.
fn line(choice: &Choice) -> Option<String> {
    match choice {
        Choice::Run(text) => Some(text.clone()),
        Choice::AgentInTerminal => Some("claude".to_owned()),
        Choice::Terminal | Choice::StartChat => None,
    }
}

/// What the keys typed before the picker showed come to: its text so far,
/// and, at a Return or Esc among them, the choice it makes and the keys
/// typed after it (for the shell). After a paste or text the picker
/// refused, a Return typed early chooses nothing: the picker opens with the
/// text so far and the keys after the Return are dropped, so what was left
/// of the command never runs unseen.
fn seed(inputs: Vec<keys::Input>) -> (String, Option<Option<Choice>>, Vec<keys::Input>) {
    let mut text = String::new();
    let mut refused = false;
    let mut inputs = inputs.into_iter();
    while let Some(input) = inputs.next() {
        match input {
            keys::Input::Text(typed) | keys::Input::Paste(typed) => {
                match picker::joined(&text, &typed) {
                    Some(joined) => text = joined,
                    None => refused = true,
                }
            }
            keys::Input::Key(key) if key == "Enter" && refused => {
                return (text, None, Vec::new());
            }
            keys::Input::Key(key) if key == "BSpace" => {
                text.pop();
            }
            keys::Input::Key(key) if key == "Enter" => {
                return (
                    text.clone(),
                    Some(picker::on_return(&text)),
                    inputs.collect(),
                );
            }
            keys::Input::Key(key) if key == "Escape" => {
                return (text, Some(Some(Choice::Terminal)), inputs.collect());
            }
            _ => {}
        }
    }
    (text, None, Vec::new())
}

impl SnapshotView {
    /// Whether a split opens the picker: the setting, unless ⌥ was held.
    pub(super) fn new_pane_asks(&self) -> bool {
        !self.new_pane.skip.enabled
    }

    /// A split was sent from the selected pane: its pane opens the picker,
    /// unless ⌥ was held on this split or the setting is off.
    pub(super) fn arm_new_pane(
        &mut self,
        plain: bool,
        direction: super::pane_actions::SplitDirection,
    ) {
        let then = self.new_pane.then.take();
        let seen = self.browser_state.pane_split.as_ref().map(|s| s.nonce);
        let from = self.browser_state.selected_pane.as_ref().and_then(|id| {
            self.browser_state
                .panes
                .iter()
                .find(|p| &p.id == id)
                .map(|p| p.label.clone())
        });
        let side = match direction {
            super::pane_actions::SplitDirection::Right => "Right of",
            super::pane_actions::SplitDirection::Down => "Below",
        };
        let place = from.map_or_else(String::new, |label| format!("{side} {label}"));
        self.new_pane.armed = (then.is_some() || (!plain && self.new_pane_asks()))
            .then_some(Armed { seen, then, place });
    }

    /// After each publication: the armed split's receipt names its pane,
    /// which lands once its stream is up and the split's hold has bound
    /// there ([`Self::land_new_pane`]).
    pub(super) fn observe_new_pane_split(&mut self) {
        let Some(seen) = self.new_pane.armed.as_ref().map(|a| a.seen) else {
            return;
        };
        let Some(split) = self
            .browser_state
            .pane_split
            .clone()
            .filter(|s| Some(s.nonce) != seen)
        else {
            return;
        };
        let Some(armed) = self.new_pane.armed.take() else {
            return;
        };
        self.new_pane.landing = split.created.map(|pane| Landing {
            pane,
            then: armed.then,
            place: armed.place,
        });
    }

    /// The new pane's stream is up and selected, and the split's hold bound
    /// there or ended: the keys it held go to the picker, which shows, or,
    /// past a Return, to the choice they made. Never to another pane.
    pub(super) fn land_new_pane(&mut self, cx: &mut Context<Self>) {
        let Some(landing) = &self.new_pane.landing else {
            return;
        };
        if self.browser_state.selected_pane.as_ref() != Some(&landing.pane)
            || !self.terminal_input_ready()
            || self.split_hold_waiting()
        {
            return;
        }
        let Some(Landing { pane, then, place }) = self.new_pane.landing.take() else {
            return;
        };
        let held = self.take_bound_split_inputs(&pane);
        let (text, choice, rest) = match then {
            Some(choice) => (String::new(), Some(Some(choice)), held),
            None => seed(held),
        };
        match choice {
            Some(Some(choice)) => {
                let mut out: Vec<keys::Input> = line(&choice)
                    .map(|line| vec![keys::Input::Text(line), keys::Input::Key("Enter".into())])
                    .unwrap_or_default();
                out.extend(rest);
                for input in out {
                    self.queue_input(input, cx);
                }
            }
            Some(None) | None => {
                let agent = choice.is_some();
                // Selected now: leaving it later leaves its shell.
                self.new_pane.entered.insert(pane.clone());
                self.browser_state
                    .new_panes
                    .insert(pane, Seed { text, agent, place });
            }
        }
        cx.notify();
    }

    /// After each publication: a marked pane that was selected and no longer
    /// is shows its shell, and one a chat took over is the chat's.
    pub(super) fn settle_new_panes(&mut self) {
        let selected = self.browser_state.selected_pane.clone();
        if let Some(pane) = selected
            .as_ref()
            .filter(|p| self.browser_state.new_panes.contains_key(*p))
        {
            self.new_pane.entered.insert(pane.clone());
        }
        let entered = &mut self.new_pane.entered;
        let chats = &self.browser_state.chat_panes;
        self.browser_state.new_panes.retain(|pane, _| {
            let left = entered.contains(pane) && selected.as_ref() != Some(pane);
            !left && !chats.contains_key(pane)
        });
        let marks = &self.browser_state.new_panes;
        entered.retain(|pane| marks.contains_key(pane));
    }

    /// What the picker on `pane` chose.
    pub(super) fn choose_new_pane(
        &mut self,
        pane: &str,
        choice: Choice,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.browser_state.selected_pane.as_deref() != Some(pane)
            || !self.browser_state.new_panes.contains_key(pane)
        {
            return;
        }
        if choice == Choice::StartChat {
            self.start_chat_here(cx);
            return;
        }
        let line = line(&choice);
        self.browser_state.new_panes.remove(pane);
        self.new_pane.entered.remove(pane);
        self.terminal_focus.focus(window, cx);
        if let Some(line) = line {
            self.queue_input(keys::Input::Text(line), cx);
            self.queue_input(keys::Input::Key("Enter".into()), cx);
        }
        cx.notify();
    }

    fn start_chat_here(&mut self, cx: &mut Context<Self>) {
        if !self.new_chat_offered() {
            self.pane_move_toast("This machine's daemon does not run agent chats.", false, cx);
            return;
        }
        if let Some(target) = super::pane_actions::Target::capture(&self.browser_state) {
            self.start_new_chat(&target, ChatPlacement::Here, cx);
        }
    }
}

#[cfg(test)]
#[path = "new_pane/tests.rs"]
mod tests;
