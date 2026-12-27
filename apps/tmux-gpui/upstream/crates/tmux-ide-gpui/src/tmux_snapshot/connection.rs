//! Quiet reconnect (r1, r2, r5): the app reconnects by itself and says nothing
//! until a drop has lasted long enough to matter, or until only the user can
//! fix it. Connection state shows in one slot in the middle of the sidebar
//! footer, between its two pairs of buttons:
//!
//! - under 2 s (1 s at startup): nothing changes on screen;
//! - to 8 s: a spinner in the slot, no words;
//! - past 8 s: "Reconnecting…", and pane titles step down to the muted ink;
//! - past 60 s on a session stream: "Offline since 10:42", a button that
//!   retries now.
//!
//! In the pane itself (reconnect, 19 Nov): nothing for the first 2 s of a
//! session stream's drop, while keys typed meanwhile wait
//! (`pending_input/reconnect.rs`); then a calm card, "Reconnecting…" with
//! how many keys wait and a "Retry now" button. Keys the reconnect could not
//! deliver show "N keys not sent…" in the pane at once and move the slot
//! straight to its words; they are never sent later.
//! The thresholds read [`Watch`]'s clock, which tests replace.
use super::other_machine::{USE, Use, words};
use super::{SnapshotView, agent_indicator::FRAMES, browser};
use gpui::{prelude::*, *};
use std::{
    rc::Rc,
    time::{Duration, Instant, SystemTime},
};

pub(super) const SPINNER_AFTER: Duration = Duration::from_secs(2);
pub(super) const STARTUP_SPINNER_AFTER: Duration = Duration::from_secs(1);
pub(super) const WORDS_AFTER: Duration = Duration::from_secs(8);
pub(super) const OFFLINE_AFTER: Duration = Duration::from_secs(60);
pub(super) const RECONNECTING: &str = "Reconnecting…";
/// The words before the app has ever had a connection (#357 review, item 3).
pub(super) const CONNECTING: &str = "Connecting…";
pub(super) const NOT_SENT: &str = "Not sent. The connection is back in a moment. Type again then.";
pub(super) const RETRY_NOW: &str = "Retry now";

/// What the pane says about keys a reconnect could not deliver.
pub(super) fn not_sent_words(keys: usize) -> String {
    match keys {
        0 => NOT_SENT.to_owned(),
        1 => "1 key not sent. Type it again when the connection is back.".to_owned(),
        n => format!("{n} keys not sent. Type them again when the connection is back."),
    }
}
/// The pane's reconnect card: "Reconnecting…", and how many keys wait.
pub(super) fn reconnecting_words(held: usize) -> String {
    match held {
        0 => RECONNECTING.to_owned(),
        1 => format!("{RECONNECTING} 1 key waits to be sent."),
        n => format!("{RECONNECTING} {n} keys wait to be sent."),
    }
}

/// What is being waited for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Kind {
    /// The first catalog after launch.
    Startup,
    /// Home's catalog.
    Home,
    /// A session window's terminal stream.
    Session,
}

/// What the slot shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(super) enum Stage {
    Quiet,
    Spinner,
    Words,
    Offline,
}

/// The stage `elapsed` into a wait. A refused key skips to the words.
pub(super) fn stage(kind: Kind, elapsed: Duration, refused: bool) -> Stage {
    let spinner = if kind == Kind::Startup {
        STARTUP_SPINNER_AFTER
    } else {
        SPINNER_AFTER
    };
    let by_time = if kind == Kind::Session && elapsed >= OFFLINE_AFTER {
        Stage::Offline
    } else if elapsed >= WORDS_AFTER {
        Stage::Words
    } else if elapsed >= spinner {
        Stage::Spinner
    } else {
        Stage::Quiet
    };
    if refused {
        by_time.max(Stage::Words)
    } else {
        by_time
    }
}

/// Whether the slot's spinner turns: only with the shared overlay attached, and
/// never under Reduce Motion, which shows one still frame instead.
pub(super) fn animates(overlay: bool, reduce_motion: bool) -> bool {
    overlay && !reduce_motion
}

/// A state only the user can fix (r3), as the worker publishes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Act {
    DaemonUpdate,
    Record,
    Credentials,
    Platform,
    Unreadable,
    /// A session window's recovery stopped.
    GaveUp,
    /// The daemon was updated past what this app speaks.
    AppUpdate,
    /// Over SSH, a different daemon answered for the machine.
    SshIdentity,
    /// The machine refused the SSH sign-in (#935).
    SshSignIn,
    /// This Mac's ssh agent or its key is locked.
    SshAgentLocked,
    /// ssh can't confirm the machine's host key (#935).
    SshHostKey,
    /// ssh gives changing answers for the machine's name (#937).
    SshUnsettled,
    /// A saved machine could not be reached; the app keeps trying (#936).
    SshFailed,
}
/// The one card Home shows for it, and the slot's short label.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Card {
    pub slot: &'static str,
    pub title: String,
    pub detail: String,
    /// The one thing that can fix it here; `None` when nothing in the app can
    /// (an app too old for the daemon), and only Copy details shows.
    pub action: Option<&'static str>,
    /// A remote machine's retry token, when the action is to retry it.
    pub retry: Option<String>,
    /// The different machine the card is about, which its own button takes.
    pub other: Option<Use>,
    /// ssh's last lines and the end of the machine's log, redacted (#936).
    pub log: Option<String>,
}
pub(super) const KEEP_RUNNING: &str = "Your sessions keep running.";
pub(super) const UPDATE_NEEDED: &str = "Update needed";
pub(super) const SETUP_NEEDED: &str = "Set up needed";
/// The slot's words while ssh refuses the machine: nothing tries it by itself.
pub(super) const BLOCKED: &str = "Connection blocked";
pub(super) const COULDNT_CONNECT: &str = "Couldn't connect";
pub(super) const COULDNT_RECONNECT: &str = "Couldn't reconnect";
pub(super) const CREDENTIALS_DETAIL: &str = "The background service refused this app's credentials. Refresh reads them again; if it still refuses, run tmux-ide doctor in Terminal.";

/// The words a user should never have to read (onboarding A0): the
/// implementation's names for the background service, the command-line tool
/// and the machine list, and a function key.
#[cfg(test)]
pub(in crate::tmux_snapshot) fn jargon(text: &str) -> Option<&'static str> {
    let lower = text.to_lowercase();
    let words: Vec<&str> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    ["daemon", "fleet", "catalog"]
        .into_iter()
        .find(|w| lower.contains(w))
        .or_else(|| words.contains(&"CLI").then_some("CLI"))
        .or_else(|| {
            words
                .iter()
                .any(|w| w.eq_ignore_ascii_case("F5"))
                .then_some("F5")
        })
}

/// The card for `state`, if anything needs the user: this Mac's daemon or
/// recovery first, then local setup, then the first remote machine.
pub(super) fn card(state: &browser::State, connected: bool) -> Option<Card> {
    use browser::local_setup::Phase as P;
    let card = |slot, title: &str, detail: &str, action: &'static str| Card {
        slot,
        title: title.into(),
        detail: detail.into(),
        action: Some(action),
        retry: None,
        other: None,
        log: None,
    };
    if let Some(act) = state.act {
        let with_log = |card: Card| Card {
            log: state.ssh_failure.as_ref().and_then(|f| f.details.clone()),
            ..card
        };
        let detail = crate::notifications::safe_text(&state.status, 240);
        return Some(match act {
            Act::DaemonUpdate => card(
                UPDATE_NEEDED,
                "Tmux IDE needs an update",
                &detail,
                "Refresh",
            ),
            Act::Record => card(
                SETUP_NEEDED,
                "The background service's details can't be read",
                &detail,
                "Refresh",
            ),
            // Refresh reads the daemon's record and its credentials again,
            // which is what fixes a rotated token; the text says so.
            Act::Credentials => card(
                SETUP_NEEDED,
                "The background service refused this app",
                CREDENTIALS_DETAIL,
                "Refresh",
            ),
            Act::Platform => card(
                SETUP_NEEDED,
                "This Mac can't verify the background service",
                &detail,
                "Refresh",
            ),
            Act::Unreadable => card(
                SETUP_NEEDED,
                "The background service's answer can't be read",
                &detail,
                "Refresh",
            ),
            Act::GaveUp => card(
                COULDNT_RECONNECT,
                COULDNT_RECONNECT,
                &detail,
                "Refresh sessions",
            ),
            Act::SshIdentity => Card {
                other: state.other_machine.clone().map(Use::Home),
                ..card(
                    SETUP_NEEDED,
                    "A different machine answered",
                    &(state.other_machine.as_ref()).map_or(detail, |other| words(&other.label)),
                    "Refresh sessions",
                )
            },
            Act::SshSignIn => with_log(card(BLOCKED, "SSH sign-in refused", &detail, "Retry")),
            Act::SshAgentLocked => with_log(card(BLOCKED, "SSH key locked", &detail, "Retry")),
            Act::SshHostKey => with_log(card(BLOCKED, "Host key not confirmed", &detail, "Retry")),
            Act::SshUnsettled => {
                with_log(card(BLOCKED, "Machine name not clear", &detail, "Retry"))
            }
            Act::SshFailed => with_log(card(
                COULDNT_CONNECT,
                "Couldn't connect to this machine",
                state.ssh_failure.as_ref().map_or(&*detail, |f| f.words),
                "Retry",
            )),
            // Nothing in the app fixes an app that is too old: no button.
            Act::AppUpdate => Card {
                action: None,
                ..card(UPDATE_NEEDED, "This app needs an update", &detail, "")
            },
        });
    }
    if connected && let Some(setup) = &state.local_setup {
        let slot = if setup.phase == P::Unsupported {
            UPDATE_NEEDED
        } else {
            SETUP_NEEDED
        };
        let title = match setup.phase {
            P::Running => return None,
            P::Available => "Set up Tmux IDE",
            P::Missing => "The command-line tool is missing",
            P::Unsupported => "The command-line tool doesn't match the app",
            P::Unrecognized => "The command-line tool wasn't recognized",
            P::Failed | P::StoppedWaiting => "Setup didn't finish",
        };
        return Some(card(
            slot,
            title,
            setup.phase.guidance(),
            setup.phase.label(),
        ));
    }
    let group = state
        .fleet
        .as_ref()?
        .groups
        .iter()
        .find(|g| g.needs_user())?;
    Some(Card {
        slot: if group.needs_update() {
            UPDATE_NEEDED
        } else {
            SETUP_NEEDED
        },
        title: format!("{} needs you", group.label),
        detail: if group.accept.is_some() {
            words(&group.label)
        } else {
            group.connection_hint().unwrap_or_default().into()
        },
        action: Some("Retry connection"),
        retry: group.retry.clone(),
        other: group.accept.clone().map(Use::Row),
        log: group
            .diagnostic
            .as_ref()
            .and_then(|d| d.details().map(str::to_owned)),
    })
}

/// How an unreachable remote machine reads (r4): unchanged for 8 s, then
/// reconnecting, then unreachable since a time, retried every minute.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Away {
    Quiet,
    Reconnecting,
    Unreachable(String),
}
impl Away {
    pub(super) fn label(&self) -> String {
        match self {
            Self::Quiet => String::new(),
            Self::Reconnecting => RECONNECTING.into(),
            Self::Unreachable(since) => {
                format!("Unreachable since {since} · trying again every minute")
            }
        }
    }
}
pub(super) fn away(elapsed: Duration, since: SystemTime) -> Away {
    if elapsed >= OFFLINE_AFTER {
        Away::Unreachable(clock_time(since))
    } else if elapsed >= WORDS_AFTER {
        Away::Reconnecting
    } else {
        Away::Quiet
    }
}

/// "10:42" in local time.
fn clock_time(at: SystemTime) -> String {
    chrono::DateTime::<chrono::Local>::from(at)
        .format("%H:%M")
        .to_string()
}

pub(super) type Clock = Rc<dyn Fn() -> (Instant, SystemTime)>;

/// When the current wait began, by the clock the thresholds read.
pub(super) struct Watch {
    since: Option<(Kind, Instant, SystemTime)>,
    /// A connection existed: a live Home or a session was shown.
    connected_once: bool,
    pub(super) clock: Clock,
    _wake: Option<Task<()>>,
    _away_wake: Option<Task<()>>,
    /// Agent marks have shown "last known" for this drop (#362): they keep
    /// it until the agent lane's re-read clears the flag, even once the link
    /// is back and the connection's words are gone.
    pub(super) agents_marked: std::cell::Cell<bool>,
    /// The input latch was set only by keys typed while reconnecting. Those
    /// keys were refused and said so; the latch then lifts by itself once the
    /// stream is back, so typing needs no click (`release_refused_keys`).
    pub(super) keys_refused: bool,
    /// Keys a reconnect could not deliver: held keys it dropped and keys
    /// refused after them. The pane's notice says how many; it clears with
    /// the latch, once the same session takes input again.
    pub(super) keys_not_sent: usize,
    /// Wakes the view when a reconnect hold's limit passes, so held keys
    /// that can no longer be delivered are reported without another event.
    pub(super) _hold_wake: Option<(Instant, Task<()>)>,
    /// #872: when "Retry now" last asked for a try, by this clock.
    pub(super) retry_asked_at: Option<Instant>,
    /// #872: repaints a held session's countdown once a second.
    pub(super) _held_wake: Option<Task<()>>,
}
impl Default for Watch {
    fn default() -> Self {
        Self {
            since: None,
            connected_once: false,
            clock: Rc::new(|| (Instant::now(), SystemTime::now())),
            _wake: None,
            _away_wake: None,
            agents_marked: std::cell::Cell::new(false),
            keys_refused: false,
            keys_not_sent: 0,
            _hold_wake: None,
            retry_asked_at: None,
            _held_wake: None,
        }
    }
}

/// The wait a publication shows, if any.
pub(super) fn waiting(state: &browser::State, connected: bool) -> Option<Kind> {
    if !connected {
        // The bridge is gone: only reopening helps, and that is loud elsewhere.
        return None;
    }
    if state.reconnect_attempt.is_some() {
        return Some(if state.surface == browser::Surface::Home {
            Kind::Home
        } else {
            Kind::Session
        });
    }
    (state.home_phase == browser::HomePhase::Loading && state.local_setup.is_none())
        .then_some(Kind::Startup)
}

/// What ssh and the machine said, line by line in the terminal's font.
fn failure_log(log: &str, bezel: &bezel_theme::Theme) -> Div {
    div()
        .debug_selector(|| "home-act-log".into())
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .font_family(bezel.font_mono.clone())
        .text_size(px(bezel_theme::TextStyle::Caption.size()))
        .text_color(bezel.warning_muted)
        .children(
            log.lines()
                .map(|line| div().w_full().truncate().child(line.to_owned())),
        )
}

impl SnapshotView {
    /// Starts or ends the wait from the latest publication, and wakes the view
    /// at each threshold so the slot changes without a new publication.
    pub(super) fn observe_connection(&mut self, cx: &mut Context<Self>) {
        self.wake_for_away_machines(cx);
        let kind = waiting(&self.browser_state, self.browser_commands.is_some());
        let watch = &mut self.connection;
        watch.connected_once |= kind.is_none()
            && self.browser_commands.is_some()
            && (self.browser_state.home_phase == browser::HomePhase::Live
                || self.browser_state.surface == browser::Surface::Workspace);
        match (kind, watch.since) {
            (None, _) => {
                watch.since = None;
                watch._wake = None;
                watch.retry_asked_at = None;
            }
            // Startup turning into a reconnect keeps its start: the wait goes on.
            (Some(kind), Some((_, at, wall))) => watch.since = Some((kind, at, wall)),
            (Some(kind), None) => {
                let (now, wall) = (watch.clock)();
                watch.since = Some((kind, now, wall));
                watch._wake = Some(cx.spawn(async move |this, cx| {
                    for after in [
                        STARTUP_SPINNER_AFTER,
                        SPINNER_AFTER,
                        WORDS_AFTER,
                        OFFLINE_AFTER,
                    ] {
                        let wait = (now + after).saturating_duration_since(Instant::now());
                        cx.background_executor().timer(wait).await;
                        if this.update(cx, |_, cx| cx.notify()).is_err() {
                            return;
                        }
                    }
                }));
            }
        }
        self.wake_for_held(cx);
    }

    /// Repaints at the 8 s and 60 s marks of each away machine.
    fn wake_for_away_machines(&mut self, cx: &mut Context<Self>) {
        let marks: Vec<Instant> = self
            .browser_state
            .fleet
            .iter()
            .flat_map(|f| f.groups.iter())
            .filter_map(|g| g.away.map(|(at, _)| at))
            .flat_map(|at| [at + WORDS_AFTER, at + OFFLINE_AFTER])
            .filter(|mark| *mark > Instant::now())
            .collect();
        self.connection._away_wake = (!marks.is_empty()).then(|| {
            cx.spawn(async move |this, cx| {
                let mut marks = marks;
                marks.sort();
                for mark in marks {
                    let wait = mark.saturating_duration_since(Instant::now());
                    cx.background_executor().timer(wait).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            })
        });
    }

    /// A key typed while the stream is down was refused (#702: never queued),
    /// or a hold was dropped while its link was still only probed.
    fn key_refused(&self) -> bool {
        self.input_interrupted
            && (self.browser_state.reconnect_attempt.is_some()
                || (self.connection.keys_refused && self.browser_state.link_probe))
    }

    /// How long the open session's stream has been reconnecting, by the
    /// watch's clock; `None` when it is not.
    pub(super) fn session_reconnecting_for(&self) -> Option<Duration> {
        let (Kind::Session, since, _) = self.connection.since? else {
            return None;
        };
        let (now, _) = (self.connection.clock)();
        Some(now.saturating_duration_since(since))
    }
    /// Moves the start of the wait back, as time passing would.
    #[cfg(test)]
    pub(super) fn age_connection_wait(&mut self, by: Duration) {
        if let Some((_, since, _)) = &mut self.connection.since {
            *since -= by;
        }
    }

    /// The slot's stage now, by the watch's clock.
    pub(super) fn connection_stage(&self) -> Stage {
        let Some((kind, since, _)) = self.connection.since else {
            return Stage::Quiet;
        };
        let (now, _) = (self.connection.clock)();
        let stage = stage(
            kind,
            now.saturating_duration_since(since),
            self.key_refused(),
        );
        // A held session's daemon answers: it is not offline (#872).
        if stage == Stage::Offline && self.pane_held().is_some() {
            Stage::Words
        } else {
            stage
        }
    }

    /// A remote machine's state while it is retried, by the watch's clock.
    pub(super) fn machine_away(&self, group: &browser::fleet::Group) -> Option<Away> {
        let (since, wall) = group.away?;
        let (now, _) = (self.connection.clock)();
        Some(away(now.saturating_duration_since(since), wall))
    }

    /// The away state of the machine that lists `session`, if it is away.
    pub(super) fn session_away(&self, session: &browser::fleet::Session) -> Option<Away> {
        let fleet = self.browser_state.fleet.as_ref()?;
        let group = fleet
            .groups
            .iter()
            .find(|g| g.sessions.iter().any(|s| std::ptr::eq(s, session)))?;
        self.machine_away(group).filter(|a| *a != Away::Quiet)
    }

    /// The slot's words: "Connecting…" until a connection has existed.
    pub(super) fn connection_words(&self) -> &'static str {
        if self.pane_held().is_some() {
            return HELD;
        }
        match self.connection.since {
            Some((Kind::Startup, _, _)) if !self.connection.connected_once => CONNECTING,
            _ => RECONNECTING,
        }
    }

    /// Pane titles step down to the muted ink once the words show.
    pub(super) fn connection_mutes_titles(&self) -> bool {
        self.connection_stage() >= Stage::Words
    }

    /// The slot between the footer's buttons. It always takes the same room,
    /// so nothing beside it moves when it fills.
    pub(super) fn connection_slot(&self, cx: &mut Context<Self>) -> AnyElement {
        let stage = self.connection_stage();
        let palette = super::design::palette(&self.theme());
        let muted = palette.text_muted;
        let act = card(&self.browser_state, self.browser_commands.is_some());
        let slot = div()
            .id("connection-slot")
            .debug_selector(|| "tmux-connection-slot".into())
            .flex_1()
            .min_w_0()
            .h(px(bezel_theme::ControlSize::Regular.height()))
            .flex()
            .items_center()
            .justify_center()
            .gap(px(crate::lattice::TIGHT))
            .text_size(px(bezel_theme::TextStyle::Caption.size()))
            .text_color(muted)
            .children(super::design::ink_probe(|| "connection-slot".into()));
        // What fills the slot fades in over Bezel's quick fade (#761); the
        // slot's own box never changes.
        let fill = div()
            .flex()
            .items_center()
            .gap(px(crate::lattice::TIGHT))
            .min_w_0();
        if let Some(act) = act {
            // What only the user can fix shows at once, whatever the clock says.
            return slot
                .child(
                    fill.debug_selector(|| "tmux-connection-act".into())
                        .child(div().size(px(6.)).rounded_full().bg(palette.warning))
                        .child(div().truncate().child(act.slot)),
                )
                .into_any_element();
        }
        let content = match stage {
            Stage::Quiet => return slot.into_any_element(),
            Stage::Spinner => fill.child(self.connection_spinner(cx)),
            Stage::Words => fill
                .child(self.connection_spinner(cx))
                .child(div().truncate().child(self.connection_words())),
            Stage::Offline => {
                let since = self
                    .connection
                    .since
                    .map_or_else(String::new, |(_, _, wall)| clock_time(wall));
                let request = self.browser_state.request;
                let hover = palette.element_hover;
                fill.child(
                    div()
                        .id("connection-retry")
                        .debug_selector(|| "tmux-connection-retry".into())
                        .px(px(crate::lattice::GAP))
                        .rounded_full()
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .truncate()
                        .aria_label("Offline. Retry now")
                        .child(format!("Offline since {since}"))
                        .on_click(cx.listener(move |view, _, _, cx| {
                            cx.stop_propagation();
                            view.retry_reconnect(request);
                        })),
                )
            }
        };
        slot.when(stage == Stage::Spinner, |slot| {
            slot.aria_label(self.connection_words())
        })
        .child(bezel_motion::fade_quick(
            SharedString::from(format!("connection-slot-{stage:?}")),
            content,
        ))
        .into_any_element()
    }

    /// Home's one card for what only the user can fix (r3): a title, that the
    /// sessions keep running, the action, and Copy details.
    pub(super) fn act_card(&self, card: Card, cx: &mut Context<Self>) -> AnyElement {
        use super::controls::{ButtonStyle, Icon, action_button_on};
        let bezel = self.home_palette();
        let request = self.browser_request;
        let retry = card.retry.clone();
        let mut details = format!("{}\n{}", card.title, card.detail);
        if let Some(log) = &card.log {
            details = format!("{details}\n\n{log}");
        }
        let action = card.action.map(|label| {
            action_button_on(
                "home-act-action",
                Some(label),
                label,
                Icon::Refresh,
                ButtonStyle::Secondary,
                &bezel,
            )
            .debug_selector(|| "home-act-action".into())
            .on_click(cx.listener(move |view, _, window, cx| {
                cx.stop_propagation();
                match &retry {
                    Some(token) => {
                        view.retry_fleet_machine(request, token, window, cx);
                    }
                    None => view.home_refresh(request, window, cx),
                }
            }))
        });
        let use_other = card.other.clone().map(|other| {
            action_button_on(
                "home-act-use",
                Some(USE),
                USE,
                Icon::Check,
                ButtonStyle::Secondary,
                &bezel,
            )
            .debug_selector(|| "home-act-use".into())
            .on_click(cx.listener(move |view, _, window, cx| {
                cx.stop_propagation();
                view.use_machine(request, &other, window, cx);
            }))
        });
        let copy = action_button_on(
            "home-act-copy",
            Some("Copy details"),
            "Copy details",
            Icon::Copy,
            ButtonStyle::Quiet,
            &bezel,
        )
        .debug_selector(|| "home-act-copy".into())
        .on_click(cx.listener(move |_, _, _, cx| {
            cx.stop_propagation();
            cx.write_to_clipboard(ClipboardItem::new_string(details.clone()));
        }));
        div()
            .debug_selector(|| "home-act-card".into())
            .w_full()
            .p(px(crate::lattice::BLOCK))
            .flex()
            .flex_col()
            .gap(px(crate::lattice::GAP))
            .rounded(px(crate::lattice::size::CARD_RADIUS))
            // The warning strip's wash, so its inked text reads 4.5:1 on it.
            .bg(rgb(super::home::strip_plate(bezel.warning, self.canvas())))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(crate::lattice::SNUG))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(bezel.warning_muted)
                    .child(div().size(px(6.)).rounded_full().bg(bezel.warning))
                    .children(super::design::ink_probe(|| "home-act-title".into()))
                    .child(card.title),
            )
            .child(
                div()
                    .text_color(bezel.warning_muted)
                    .children(super::design::ink_probe(|| "home-act-detail".into()))
                    .child(format!("{} {KEEP_RUNNING}", card.detail)),
            )
            .children(card.log.map(|log| failure_log(&log, &bezel)))
            .child(
                div()
                    .flex()
                    .gap(px(crate::lattice::GAP))
                    .children(action)
                    .children(use_other)
                    .child(copy),
            )
            .into_any_element()
    }

    /// The spinner's glyph box: the shared overlay paints its frames, or, under
    /// Reduce Motion, one still frame.
    fn connection_spinner(&self, cx: &App) -> AnyElement {
        let slots = self.agent_animation.clone();
        let moving = animates(slots.attached(), cx.reduce_motion());
        div()
            .relative()
            .w(px(12.))
            .flex_none()
            .child(
                div()
                    .when(moving, |glyph| glyph.text_color(transparent_black()))
                    .child(FRAMES[if moving { slots.frame() } else { 0 }]),
            )
            .when(moving, |glyph| {
                glyph.child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, _| slots.reserve(bounds, window),
                    )
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
                )
            })
            .into_any_element()
    }

    /// With the sidebar hidden, the same slot floats at the window's bottom left
    /// on a glass capsule, but only while it has something to show.
    pub(super) fn floating_connection_slot(
        &self,
        sidebar_shown: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if sidebar_shown
            || (self.connection_stage() == Stage::Quiet
                && card(&self.browser_state, self.browser_commands.is_some()).is_none())
        {
            return None;
        }
        use bezel_ui::surface::Surfaced as _;
        let bezel = bezel_theme::Theme::of(cx).clone();
        Some(
            div()
                .debug_selector(|| "tmux-connection-float".into())
                .absolute()
                .left(px(bezel_theme::Theme::SPACE * 2.))
                .bottom(px(bezel_theme::Theme::SPACE * 2.))
                .w(px(180.))
                .px(px(crate::lattice::TIGHT))
                .rounded_full()
                .child(self.connection_slot(cx))
                .surface(
                    &bezel,
                    bezel_theme::SurfaceStyle::Glass(bezel_theme::Glass::Regular),
                )
                .into_any_element(),
        )
    }

    /// The reconnect card's words, once a session stream's drop (or a hold
    /// on a suspect link) has lasted [`SPINNER_AFTER`]; `None` before.
    pub(super) fn reconnect_card(&self) -> Option<String> {
        // ssh refused, and nothing tries again by itself: say so at once (#935).
        if matches!(
            self.browser_state.act,
            Some(Act::SshSignIn | Act::SshAgentLocked | Act::SshHostKey | Act::SshUnsettled)
        ) && self.browser_state.reconnect_attempt.is_some()
        {
            return Some(crate::notifications::safe_text(
                &self.browser_state.status,
                240,
            ));
        }
        // The daemon said why: at once, whatever the clock (#872).
        if let Some(words) = self.held_card() {
            return Some(words);
        }
        let held = self.reconnect_held();
        let dropped = self.session_reconnecting_for().unwrap_or_default();
        let waited = held.map_or(dropped, |(_, waited)| waited.max(dropped));
        (waited >= SPINNER_AFTER
            && (self.browser_state.reconnect_attempt.is_some() || held.is_some()))
        .then(|| {
            let words = reconnecting_words(held.map_or(0, |(keys, _)| keys));
            // Once the drop lasts, why the last try failed (#936).
            match &self.browser_state.ssh_failure {
                Some(why) if waited >= WORDS_AFTER => format!("{words} {}", why.words),
                _ => words,
            }
        })
    }

    /// What the pane's toast says: the keys not sent, else the reconnect card.
    pub(super) fn pane_notice(&self) -> Option<String> {
        if self.key_refused() {
            Some(not_sent_words(self.connection.keys_not_sent))
        } else if self.refused_scrolled_up() {
            Some(super::pane_choice::NOT_SENT_SCROLLED_UP.into())
        } else {
            self.reconnect_card()
        }
    }

    /// Where a pane's toast sits: over the selected pane's card, or over the
    /// whole terminal without cards.
    pub(super) fn toast_area(&self, width: f32) -> Div {
        let rect = self.card_layout(width).and_then(|cards| {
            let selected = self.browser_state.selected_pane.as_ref()?;
            let region = cards.regions.iter().find(|r| &r.id == selected)?;
            Some(cards.content(region))
        });
        let area = match rect {
            Some(rect) => div()
                .left(rect.origin.x)
                .top(rect.origin.y)
                .w(rect.size.width)
                .h(rect.size.height),
            None => div().inset_0(),
        };
        area.absolute()
    }

    /// In the pane the keys were typed in, on glass: "N keys not sent…" from
    /// the first key a reconnect could not deliver until the stream is back;
    /// how to go on, when the pane is scrolled up and refused a key;
    /// otherwise, from 2 s into a drop, "Reconnecting…" with "Retry now".
    pub(super) fn not_sent_toast(&self, width: f32, cx: &mut Context<Self>) -> Option<AnyElement> {
        let refused = self.key_refused() || self.refused_scrolled_up();
        let words = self.pane_notice()?;
        use bezel_ui::surface::Surfaced as _;
        let bezel = bezel_theme::Theme::of(cx).clone();
        let ink = toast_ink(&bezel);
        Some(
            self.toast_area(width)
                .flex()
                .items_end()
                .justify_center()
                .pb(px(crate::lattice::MARGIN))
                .child(
                    div()
                        .debug_selector(move || {
                            if refused {
                                "tmux-not-sent".into()
                            } else {
                                "tmux-reconnect-card".into()
                            }
                        })
                        .mx(px(crate::lattice::BLOCK))
                        .px(px(crate::lattice::INSET))
                        .py(px(crate::lattice::GAP))
                        .rounded_full()
                        .flex()
                        .items_center()
                        .gap(px(crate::lattice::GAP))
                        .text_color(ink)
                        .text_size(px(bezel_theme::TextStyle::Callout.size()))
                        .children(super::design::ink_probe(|| "not-sent".into()))
                        .child(words)
                        .when(
                            !refused && self.browser_state.reconnect_attempt.is_some(),
                            |card| card.child(self.retry_now_button(cx)),
                        )
                        .surface(
                            &bezel,
                            bezel_theme::SurfaceStyle::Glass(bezel_theme::Glass::Regular),
                        ),
                )
                .into_any_element(),
        )
    }
}

impl SnapshotView {
    /// The card's "Retry now": tries the reconnect at once, for the request
    /// the card was drawn for.
    fn retry_now_button(&self, cx: &mut Context<Self>) -> AnyElement {
        let request = self.browser_state.request;
        let hover = super::design::palette(&self.theme()).element_hover;
        let label = self.retry_now_label();
        div()
            .id("reconnect-retry-now")
            .debug_selector(|| "tmux-reconnect-retry".into())
            .px(px(crate::lattice::GAP))
            .rounded_full()
            .cursor_pointer()
            .font_weight(FontWeight::SEMIBOLD)
            .hover(move |s| s.bg(hover))
            .aria_label(label)
            .child(label)
            .on_click(cx.listener(move |view, _, _, cx| {
                cx.stop_propagation();
                // One try at a time: a second click waits for the answer.
                if !view.retry_trying() && view.retry_reconnect(request) {
                    view.connection.retry_asked_at = Some((view.connection.clock)().0);
                    view.wake_for_held(cx);
                    cx.notify();
                }
            }))
            .into_any_element()
    }
}

/// The toast's text: Bezel's text ink, opaque, moved just far enough to read
/// 4.5:1 on the glass over a white desktop and over a black one.
pub(super) fn toast_ink(bezel: &bezel_theme::Theme) -> Hsla {
    let pack = |c: Hsla| u32::from(Rgba::from(c)) >> 8;
    let plates: Vec<u32> = [0xffffff, 0x000000]
        .into_iter()
        .map(|desktop| pack(glass_over(bezel, desktop)))
        .collect();
    let text = bezel_theme::flatten(bezel.text, glass_over(bezel, 0xffffff));
    rgb(crate::contrast::ink(pack(text), &plates, 4.5)).into()
}

/// What Regular glass shows over a flat desktop of `desktop`, by its transfer
/// line: `gain * backdrop + tint`.
pub(super) fn glass_over(bezel: &bezel_theme::Theme, desktop: u32) -> Hsla {
    let spec = bezel_theme::SurfaceStyle::Glass(bezel_theme::Glass::Regular).spec(bezel);
    let (tint, back) = (Rgba::from(spec.tint), rgb(desktop));
    let channel = |b: f32, t: f32| (spec.gain * b + t * tint.a).clamp(0., 1.);
    Rgba {
        r: channel(back.r, tint.r),
        g: channel(back.g, tint.g),
        b: channel(back.b, tint.b),
        a: 1.,
    }
    .into()
}

#[path = "network_watch.rs"]
pub(super) mod network_watch;

#[path = "connection_held.rs"]
mod held;
pub(super) use held::HELD;

#[cfg(test)]
#[path = "connection_tests.rs"]
mod tests;
