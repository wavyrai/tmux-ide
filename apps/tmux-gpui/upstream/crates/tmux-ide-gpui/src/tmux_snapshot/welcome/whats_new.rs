//! What's new, once per version (onboarding A5): a small card on Home the
//! first time a version runs, from the same per-version list Commands →
//! What's new shows in full.
use super::*;
use crate::typography::{self, Typeset as _};
use bezel_ui::widgets::{ButtonStyle, Buttons as _};

/// The changes, newest first. A version's own entry is what its card shows;
/// "Earlier" collects what came before versions were listed.
pub(in crate::tmux_snapshot) const RELEASES: &[(&str, &[&str])] = &[
    (
        "0.1.31",
        &[
            "tmux-ide keeps working while tmux is busy, and says so when tmux doesn't answer.",
            "Try again after a failed New session no longer makes a second one.",
            "The list of sessions keeps working with more than 125 panes open.",
            "Update tmux-ide to 2.9.39 with this version, also on the machines you connect to.",
        ],
    ),
    (
        "0.1.30",
        &[
            "A security fix: another program on this Mac can no longer stop tmux-ide in the background.",
            "Update tmux-ide to 2.9.38 with this version, also on the machines you connect to.",
        ],
    ),
    (
        "0.1.29",
        &[
            "New session starts a session with one click. Right-click a session to rename it.",
            "A calmer look, with the new themes Neutral and Neutral Dark. A theme you picked stays.",
            "Colour says what an agent is doing: blue is working, amber needs you, green is done.",
            "Drag the sidebar's edge to make it wider. Update tmux-ide to 2.9.37 with this version.",
        ],
    ),
    (
        "0.1.28",
        &[
            "New session works when tmux isn't running yet, and the session opens by itself.",
            "Home stays calm without tmux, also in the background.",
            "Chat works right after you log in. Needs tmux-ide 2.9.34.",
            "A key you hold down never answers a permission request, and a request must be in view first.",
        ],
    ),
    (
        "0.1.27",
        &[
            "Typing stays quick while a pane prints a lot, and sessions open faster. Needs tmux-ide 2.9.33.",
            "SSH: a failed connection says why, and a refused sign-in is no longer tried again and again.",
            "A different machine that answers under a saved name is refused until you accept it.",
            "A session that can't open says why on Home, and the app stops trying.",
        ],
    ),
    (
        "0.1.26",
        &[
            "Sessions with many panes open faster: the window on screen loads first. Needs tmux-ide 2.9.32.",
            "The old window stays up until the new one is ready, and fast clicks end on the last one.",
            "Keys typed right after you click a pane wait for it, and sidebar notices are no longer cut off.",
            "SSH: a network change no longer closes a working connection, and a dropped one no longer uses a full CPU core.",
        ],
    ),
    (
        "0.1.25",
        &[
            "⌘V pastes a screenshot into a terminal pane on any machine, so an agent there can open it.",
            "Drop a file on the selected pane to paste it the same way.",
            "Both need tmux-ide 2.9.31 on the pane's machine.",
            "Chat installs its agent by itself, once per machine, with tmux-ide 2.9.31.",
        ],
    ),
    (
        "0.1.24",
        &[
            "Split with ⌘D and choose what the new pane is: a terminal, a chat, or a command you type.",
            "Chat panes (preview) fit narrow panes. Pictures in chat come in a later version.",
            "Forward port… in Commands opens a remote dev server on this Mac.",
            "Saved machines on slow SSH links stay connected, and Home reconnects after a restart.",
        ],
    ),
    (
        "0.1.23",
        &[
            "A copy made in a pane, on this Mac or another machine, lands on the Mac clipboard.",
            "Panes keep 10,000 lines of scrollback.",
            "Home keeps its rows when another machine changes, and reconnects a restarted machine.",
            "Add your machines in the setup guide, and Shift-click opens links.",
        ],
    ),
    (
        "0.1.22",
        &[
            "Sessions come back by themselves after a dropped link, sleep, a slow SSH link or a remote restart.",
            "Keys typed during a drop are sent once it's back, or the pane says they weren't sent.",
            "Panes with a long scrollback open, and a pane that can't open says why, with Retry now.",
            "Sessions with floating panes open, and switching apps no longer reconnects Home.",
        ],
    ),
    (
        "0.1.21",
        &[
            "A setup guide for the window's look and the keys you'll use: Commands, Welcome to Tmux IDE.",
            "Sessions on other machines open faster over SSH and no longer fail to open after a pause.",
            "Typed keys show sooner over slow SSH links.",
            "Panes load their older lines as you scroll up to them, instead of all at once.",
        ],
    ),
    (
        "0.1.20",
        &[
            "Sessions over 24 panes on other machines open one window at a time, as on this Mac.",
            "The cursor glides to its new place; turn it off in Commands or with Reduce Motion.",
            "The sidebar stays quick with many sessions.",
            "Markdown readers resize with the window, and plain browser panes say they lack Tmux IDE controls.",
        ],
    ),
    (
        "0.1.19",
        &[
            "Typing, commands and trackpad scrolling over SSH stay quick next to busy panes.",
            "A session with more than 24 panes opens one window at a time on this Mac.",
            "Panes in windows that are not on screen stop using the connection until you show them.",
            "SSH connections the app opens close when it quits, even after a crash.",
        ],
    ),
    (
        "0.1.18",
        &[
            "Splitting or closing a pane from another tmux client no longer reconnects the terminal.",
            "Using the app takes the window size back from another tmux client on the same window.",
            "A pane says when its images are no longer available, so you know to redraw them.",
            "A click on a busy agent opens it the first time, and Tab reaches each machine's actions on Home.",
        ],
    ),
    (
        "0.1.17",
        &[
            "Terminals reconnect by themselves when the connection to the background service or tmux drops.",
            "A welcome screen sets Tmux IDE up in one click.",
            "Setup and connection problems say what happened in plain words.",
            "About Tmux IDE, in the Tmux IDE menu, shows the versions of the app, the background service and tmux.",
        ],
    ),
    (
        "Earlier",
        &[
            "Home and machines · Agent search, machine filters, observation retry and load more, plus saved-machine management.",
            "Workspace · New terminal windows and named Claude or Codex agents; pane rename, split, zoom and confirmed close.",
            "Native controls · Pane header menus, sidebar visibility, searchable Commands and keyboard reference popovers.",
            "Terminal font · Installed family selection, size controls and automatic symbol fallbacks, saved for the next launch.",
        ],
    ),
];
/// The notes for exactly `version`, if it has any.
pub(in crate::tmux_snapshot) fn notes(version: &str) -> Option<&'static [&'static str]> {
    RELEASES
        .iter()
        .find(|(v, _)| *v == version && *v != "Earlier")
        .map(|(_, notes)| *notes)
}
/// The card shows once a version: for someone welcomed (or already set up),
/// with the welcome closed, the first time this version has notes.
pub(in crate::tmux_snapshot) fn due(welcome: &State) -> Option<&'static [&'static str]> {
    if !welcome.ready || !welcome.welcomed || welcome.open {
        return None;
    }
    let version = welcome.version.as_deref()?;
    if welcome.whats_new_seen.as_deref() == Some(version) {
        return None;
    }
    notes(version)
}

impl SnapshotView {
    /// The card's two keyboard stops while it shows: See everything, Close.
    pub(in crate::tmux_snapshot) fn whats_new_stops(
        &mut self,
        cx: &App,
    ) -> Option<[FocusHandle; 2]> {
        due(&self.welcome)?;
        while self.welcome.whats_new_focus.len() < 2 {
            self.welcome.whats_new_focus.push(cx.focus_handle());
        }
        Some([
            self.welcome.whats_new_focus[0].clone(),
            self.welcome.whats_new_focus[1].clone(),
        ])
    }
    /// Whether the keyboard is on one of the card's buttons.
    pub(in crate::tmux_snapshot) fn whats_new_focused(&self, window: &Window) -> bool {
        due(&self.welcome).is_some()
            && self
                .welcome
                .whats_new_focus
                .iter()
                .any(|focus| focus.is_focused(window))
    }
    pub(in crate::tmux_snapshot) fn close_whats_new(&mut self, cx: &mut Context<Self>) {
        self.welcome.whats_new_seen = self.welcome.version.clone();
        self.save_welcome(cx);
        cx.notify();
    }
    pub(in crate::tmux_snapshot) fn whats_new_card(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        use bezel_ui::surface::Surfaced as _;
        let [all_focus, close_focus] = self.whats_new_stops(cx)?;
        let notes = due(&self.welcome)?;
        let version = self.welcome.version.clone()?;
        let bezel = super::super::glass_ink::on_regular_glass(&self.home_palette());
        let title = format!("What's new in Tmux IDE {version}");
        let ring = bezel.ring;
        Some(
            bezel_ui::popover::popover_card(&bezel)
                .typeset(typography::TEXT)
                .id("whats-new")
                .debug_selector(|| "whats-new".into())
                .role(Role::Dialog)
                .aria_label(title.clone())
                .absolute()
                .right(px(crate::lattice::MARGIN))
                .bottom(px(crate::lattice::MARGIN))
                .w(px(340.))
                .p(px(crate::lattice::BLOCK))
                .flex()
                .flex_col()
                .gap(px(crate::lattice::GAP))
                .occlude()
                .text_color(bezel.text)
                .child(
                    div()
                        .debug_selector(|| "whats-new-title".into())
                        .typeset(typography::HEADING)
                        .child(title),
                )
                .children(notes.iter().enumerate().map(|(index, note)| {
                    div()
                        .debug_selector(move || format!("whats-new-note-{index}"))
                        .flex()
                        .gap(px(crate::lattice::SNUG))
                        .typeset(typography::TEXT)
                        .child("•")
                        .child(div().flex_1().min_w_0().child(*note))
                }))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(crate::lattice::GAP))
                        .child(
                            bezel
                                .button("See everything", ButtonStyle::Ghost, None)
                                .typeset(typography::LABEL.medium())
                                .h(px(crate::lattice::size::BUTTON))
                                .px(px(crate::lattice::INSET))
                                .rounded(px(crate::lattice::size::PILL))
                                .id("whats-new-all")
                                .debug_selector(|| "whats-new-all".into())
                                .role(Role::Button)
                                .aria_label("See everything")
                                .track_focus(&all_focus.tab_stop(true))
                                .border_1()
                                .border_color(transparent_black())
                                .focus_visible(move |s| s.border_color(ring))
                                .cursor_pointer()
                                .on_click(cx.listener(|view, _, window, cx| {
                                    cx.stop_propagation();
                                    view.close_whats_new(cx);
                                    view.open_whats_new(window, cx);
                                })),
                        )
                        .child(
                            bezel
                                .button("Close", ButtonStyle::Ghost, None)
                                .typeset(typography::LABEL.medium())
                                .h(px(crate::lattice::size::BUTTON))
                                .px(px(crate::lattice::INSET))
                                .rounded(px(crate::lattice::size::PILL))
                                .id("whats-new-close")
                                .debug_selector(|| "whats-new-close".into())
                                .role(Role::Button)
                                .aria_label("Close What's new")
                                .track_focus(&close_focus.tab_stop(true))
                                .border_1()
                                .border_color(transparent_black())
                                .focus_visible(move |s| s.border_color(ring))
                                .cursor_pointer()
                                .on_click(cx.listener(|view, _, window, cx| {
                                    cx.stop_propagation();
                                    view.close_whats_new(cx);
                                    view.terminal_focus.focus(window, cx);
                                })),
                        ),
                )
                .surface(&bezel, bezel.popover_surface)
                .into_any_element(),
        )
    }
}
