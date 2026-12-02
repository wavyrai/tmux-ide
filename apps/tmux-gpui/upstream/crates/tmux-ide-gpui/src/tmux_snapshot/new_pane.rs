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
pub(super) use picker::{Choice, Picker};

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

    fn header(&self, host: &Host, _: &mut App) -> Option<AnyElement> {
        let ink = super::pane_chrome::header_ink(host.theme);
        Some(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_color(ink.text)
                .child("New pane")
                .into_any_element(),
        )
    }

    fn key(&mut self, event: &KeyDownEvent, _: &Host, window: &mut Window, cx: &mut App) -> bool {
        self.body
            .update(cx, |picker, cx| picker.key(event, window, cx))
    }

    #[cfg(any(test, feature = "visual-capture"))]
    fn as_any(&self) -> &dyn Any {
        self
    }
}

/// The window's side of the picker.
#[derive(Default)]
pub(super) struct NewPanes {
    /// A split the app sent that opens the picker: the split outcome that
    /// was in the state when it went out, which is never this split's.
    /// What to do with its pane without the picker, when the palette chose
    /// already.
    armed: Option<(Option<uuid::Uuid>, Option<Choice>)>,
    /// The next split skips the picker (⌥ was held).
    pub(super) plain: bool,
    /// The next split's pane runs this choice at once (⌘K "new").
    pub(super) then: Option<Choice>,
    /// A pane the palette split, and the choice to run once it is ready.
    run: Option<(String, Choice)>,
    /// Marked panes that have been selected: leaving one leaves its shell.
    entered: BTreeSet<String>,
    /// "Ask what a new pane should be", saved as its opposite so that a
    /// missing file means on.
    pub(super) skip: super::opaque_window::Setting,
    loading: bool,
}

impl SnapshotView {
    /// Whether a split opens the picker: the setting, unless ⌥ was held.
    pub(super) fn new_pane_asks(&self) -> bool {
        !self.new_pane.skip.enabled
    }

    /// A split was sent: its pane opens the picker, unless ⌥ was held or
    /// the setting is off. ⌥ counts for this split only.
    pub(super) fn arm_new_pane(&mut self) {
        let plain = std::mem::take(&mut self.new_pane.plain);
        let then = self.new_pane.then.take();
        let seen = self.browser_state.pane_split.as_ref().map(|s| s.nonce);
        self.new_pane.armed =
            (then.is_some() || (!plain && self.new_pane_asks())).then_some((seen, then));
    }

    /// After each publication: the armed split's receipt marks its pane, and
    /// the keys typed since the click become the picker's text.
    pub(super) fn observe_new_pane_split(&mut self) {
        let Some((seen, _)) = &self.new_pane.armed else {
            return;
        };
        let seen = *seen;
        let Some(split) = self
            .browser_state
            .pane_split
            .clone()
            .filter(|s| Some(s.nonce) != seen)
        else {
            return;
        };
        let then = self.new_pane.armed.take().and_then(|(_, then)| then);
        match (split.created, then) {
            (Some(pane), Some(choice)) => self.new_pane.run = Some((pane, choice)),
            (Some(pane), None) => {
                let typed = self.take_split_text();
                self.browser_state.new_panes.insert(pane, typed);
            }
            (None, _) => {}
        }
    }

    /// Before the panels are drawn: a marked pane that was selected and no
    /// longer is shows its shell, and one a chat took over is the chat's. A
    /// pane the palette split runs its choice once its shell takes input.
    pub(super) fn settle_new_panes(&mut self, window: &Window, cx: &mut Context<Self>) {
        if let Some((pane, _)) = &self.new_pane.run
            && self.browser_state.selected_pane.as_ref() == Some(pane)
            && self.terminal_input_ready()
            && let Some((pane, choice)) = self.new_pane.run.take()
        {
            let view = cx.entity().downgrade();
            window.defer(cx, move |window, cx| {
                let _ = view.update(cx, |view, cx| {
                    view.browser_state
                        .new_panes
                        .insert(pane.clone(), String::new());
                    view.choose_new_pane(&pane, choice, window, cx);
                });
            });
        }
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
        let line = match choice {
            Choice::Terminal => None,
            Choice::Run(text) => Some(text),
            Choice::AgentInTerminal => Some("claude".to_owned()),
            Choice::StartChat => {
                self.start_chat_here(cx);
                return;
            }
        };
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
