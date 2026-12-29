//! Dev-server port forwarding (#899) in a window: "Forward port…" opens
//! `localhost:N` on the Mac to port N on the machine the window shows.
//!
//! PM decision (1 Dec 2026): a forward belongs to the window that started it.
//! It stops when the window closes, when the window switches to another
//! machine (the status line says so), when the machine can't be reached, and
//! when the app quits. The Mac port is the remote port's number when free,
//! otherwise a free one, which the header shows.
use super::{SnapshotView, browser::NativeOwner};
use gpui::{prelude::*, *};
use std::time::{Duration, Instant};

/// How long a "Stopped forward…" notice stays in the status line.
const NOTICE_FOR: Duration = Duration::from_secs(6);
/// While forwards exist, the UI task looks at them this often, so a machine
/// that went away shows within a couple of seconds.
const CHECK_EVERY: Duration = Duration::from_secs(2);

/// One open forward as the window sees it. The app's is
/// `herdr_client::tmux_daemon::PortForward`; tests use a fake.
pub(super) trait Forwarded: Send {
    fn local_port(&self) -> u16;
    /// What the forward holds, as a browser types it: "localhost:3000".
    fn local_address(&self) -> String {
        format!("localhost:{}", self.local_port())
    }
    fn remote_port(&self) -> u16;
    /// False once the machine could not be reached and the forward closed.
    fn reachable(&self) -> bool;
    fn close(&self);
}

#[cfg(unix)]
impl Forwarded for herdr_client::tmux_daemon::PortForward {
    fn local_port(&self) -> u16 {
        Self::local_port(self)
    }
    fn local_address(&self) -> String {
        Self::local_address(self)
    }
    fn remote_port(&self) -> u16 {
        Self::remote_port(self)
    }
    fn reachable(&self) -> bool {
        !matches!(
            self.state(),
            herdr_client::tmux_daemon::ForwardState::Unreachable
        )
    }
    fn close(&self) {
        Self::close(self);
    }
}

struct Entry {
    forward: Box<dyn Forwarded>,
    /// The machine's name as the window shows it.
    machine: String,
    /// The session and pane the user started it from: its header shows it.
    session: Option<String>,
    pane: Option<String>,
}

/// A forward ends with its entry: stopped, its window closed, or the app quit.
impl Drop for Entry {
    fn drop(&mut self) {
        self.forward.close();
    }
}

impl Entry {
    /// "localhost:3000 → box:3000", naming the address the forward holds.
    fn label(&self) -> String {
        format!(
            "{} → {}:{}",
            self.forward.local_address(),
            self.machine,
            self.forward.remote_port()
        )
    }
}

/// The port the user typed: digits only, 1..65535.
pub(super) fn parse_port(text: &str) -> Option<u16> {
    let text = text.trim();
    if text.is_empty() || text.len() > 5 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse::<u16>().ok().filter(|port| *port != 0)
}

#[derive(Default)]
pub(super) struct PortForwards {
    owner: Option<NativeOwner>,
    /// The machine the forwards reach (its source's machine key).
    machine: Option<String>,
    forwards: Vec<Entry>,
    /// A port being opened, and a counter that tells stale results apart.
    opening: Option<(u16, u64)>,
    generation: u64,
    notice: Option<(String, Instant)>,
    checked: Option<Instant>,
}

/// A port of this Mac needs no forward, and one is opened only where the app
/// may do things.
fn forwards_to(source: &herdr_client::tmux_daemon::CatalogSource) -> bool {
    source.is_remote() && source.may_change()
}

impl PortForwards {
    pub(super) fn new(owner: Option<NativeOwner>) -> Self {
        Self {
            owner,
            ..Self::default()
        }
    }

    /// The machine key the window shows, local or remote.
    fn shown_key(&self) -> Option<String> {
        let source = self.owner.as_ref()?.observation_source().ok()?;
        Some(source.machine_key())
    }

    /// Whether "Forward port…" applies: the window shows a remote machine.
    pub(super) fn available(&self) -> bool {
        (self.owner.as_ref())
            .and_then(|owner| owner.observation_source().ok())
            .is_some_and(|source| forwards_to(&source))
    }

    /// The forwards' header labels in `pane` of `session`.
    pub(super) fn labels_for(&self, session: Option<&str>, pane: &str) -> Vec<(u16, String)> {
        self.forwards
            .iter()
            .filter(|entry| {
                entry.session.as_deref() == session && entry.pane.as_deref() == Some(pane)
            })
            .map(|entry| (entry.forward.remote_port(), entry.label()))
            .collect()
    }

    /// Every open forward: (remote port, label).
    pub(super) fn list(&self) -> Vec<(u16, String)> {
        (self.forwards.iter())
            .map(|entry| (entry.forward.remote_port(), entry.label()))
            .collect()
    }

    #[cfg(test)]
    pub(super) fn local_ports(&self) -> Vec<u16> {
        (self.forwards.iter())
            .map(|entry| entry.forward.local_port())
            .collect()
    }

    pub(super) fn opening(&self) -> Option<u16> {
        self.opening.map(|(port, _)| port)
    }

    pub(super) fn notice(&self, now: Instant) -> Option<&str> {
        (self.notice.as_ref())
            .filter(|(_, until)| now < *until)
            .map(|(text, _)| text.as_str())
    }

    fn say(&mut self, text: String, now: Instant) {
        self.notice = Some((text, now + NOTICE_FOR));
    }

    /// Starts opening `port`; `None` when one is already opening or the port
    /// is already forwarded (then the notice says where).
    pub(super) fn begin(&mut self, port: u16, now: Instant) -> Option<u64> {
        if self.opening.is_some() {
            return None;
        }
        if (self.forwards.iter()).any(|e| e.forward.remote_port() == port) {
            self.say(format!("Port {port} is already forwarded"), now);
            return None;
        }
        self.generation += 1;
        self.opening = Some((port, self.generation));
        Some(self.generation)
    }

    /// The open finished. A result for a machine the window no longer shows,
    /// or one superseded by a later open, is closed at once.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn opened(
        &mut self,
        generation: u64,
        key: &str,
        result: Result<Box<dyn Forwarded>, String>,
        machine: &str,
        session: Option<String>,
        pane: Option<String>,
        now: Instant,
    ) {
        if self
            .opening
            .is_none_or(|(_, current)| current != generation)
        {
            if let Ok(forward) = result {
                forward.close();
            }
            return;
        }
        let (port, _) = self.opening.take().unwrap_or_default();
        match result {
            Err(error) => self.say(format!("Couldn't forward port {port}: {error}"), now),
            Ok(forward) => {
                if self.machine.as_deref().is_some_and(|known| known != key) {
                    forward.close();
                    return;
                }
                self.machine = Some(key.to_owned());
                let entry = Entry {
                    forward,
                    machine: machine.to_owned(),
                    session,
                    pane,
                };
                if entry.forward.local_port() != entry.forward.remote_port() {
                    // Short: the status slot beside the sidebar holds two lines.
                    let text = format!(
                        "Port {} was taken; using {}",
                        entry.forward.remote_port(),
                        entry.forward.local_port()
                    );
                    self.say(text, now);
                }
                self.forwards.push(entry);
            }
        }
    }

    /// The user stopped the forward of `remote`.
    pub(super) fn stop(&mut self, remote: u16) -> bool {
        let Some(index) = (self.forwards.iter()).position(|e| e.forward.remote_port() == remote)
        else {
            return false;
        };
        self.forwards.remove(index).forward.close();
        true
    }

    /// Keeps the forwards to the machine the window shows (`key`): another
    /// machine stops them all, and a machine that can't be reached stops its
    /// own. Each stop says so. `None` (Home, a window between routes) keeps
    /// them. Returns true when anything changed.
    pub(super) fn sync(&mut self, key: Option<&str>, now: Instant) -> bool {
        let mut changed = self.notice.as_ref().is_some_and(|(_, until)| now >= *until);
        if changed {
            self.notice = None;
        }
        if let (Some(shown), Some(known)) = (key, self.machine.as_deref())
            && shown != known
        {
            // Short, to fit the status slot's line: "Stopped forward to box:3000".
            let stopped: Vec<String> = (self.forwards.iter())
                .map(|e| format!("{}:{}", e.machine, e.forward.remote_port()))
                .collect();
            for entry in self.forwards.drain(..) {
                entry.forward.close();
            }
            self.machine = None;
            self.opening = None;
            match stopped.as_slice() {
                [] => {}
                [one] => self.say(format!("Stopped forward to {one}"), now),
                many => self.say(
                    format!("Stopped {} forwards: {}", many.len(), many.join(", ")),
                    now,
                ),
            }
            changed = true;
        }
        let gone: Vec<String> = (self.forwards.iter())
            .filter(|entry| !entry.forward.reachable())
            .map(|entry| format!("Stopped forward: can't reach {}", entry.machine))
            .collect();
        if !gone.is_empty() {
            self.forwards.retain(|entry| {
                let keep = entry.forward.reachable();
                if !keep {
                    entry.forward.close();
                }
                keep
            });
            if let Some(last) = gone.into_iter().last() {
                self.say(last, now);
            }
            changed = true;
        }
        if self.forwards.is_empty() && self.opening.is_none() {
            self.machine = None;
        }
        self.checked = Some(now);
        changed
    }

    /// When the UI task must run: a notice to clear, or forwards to check.
    pub(super) fn due_at(&self) -> Option<Instant> {
        let check = (!self.forwards.is_empty())
            .then(|| self.checked.map(|at| at + CHECK_EVERY))
            .flatten();
        [self.notice.as_ref().map(|(_, until)| *until), check]
            .into_iter()
            .flatten()
            .min()
    }
}

/// A forward that only shows, for the window captures.
#[cfg(feature = "visual-capture")]
struct Shown(u16, u16);
#[cfg(feature = "visual-capture")]
impl Forwarded for Shown {
    fn local_port(&self) -> u16 {
        self.0
    }
    fn remote_port(&self) -> u16 {
        self.1
    }
    fn reachable(&self) -> bool {
        true
    }
    fn close(&self) {}
}

#[cfg(feature = "visual-capture")]
impl PortForwards {
    /// `+forward` captures: a forward from `pane`, as a real open shows it.
    pub(super) fn show_for_capture(
        &mut self,
        session: Option<String>,
        pane: String,
        machine: &str,
        (local, remote): (u16, u16),
        now: Instant,
    ) {
        if let Some(generation) = self.begin(remote, now) {
            self.opened(
                generation,
                "capture",
                Ok(Box::new(Shown(local, remote))),
                machine,
                session,
                Some(pane),
                now,
            );
        }
    }
}

impl SnapshotView {
    /// Runs on the UI task.
    pub(super) fn tick_port_forwards(&mut self, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        let key = self.port_forwards.shown_key();
        if self.port_forwards.sync(key.as_deref(), now) {
            cx.notify();
        }
    }

    /// "Forward port N": opens it on a background worker.
    pub(super) fn start_port_forward(&mut self, port: u16, cx: &mut Context<Self>) {
        let now = cx.background_executor().now();
        #[cfg(unix)]
        {
            let Some(source) = (self.port_forwards.owner.as_ref())
                .and_then(|owner| owner.observation_source().ok())
                .filter(forwards_to)
            else {
                return;
            };
            let Some(generation) = self.port_forwards.begin(port, now) else {
                cx.notify();
                return;
            };
            let key = source.machine_key();
            let machine = match self.browser_state.remote_copy.machine.trim() {
                "" => "remote".to_owned(),
                name => name.to_owned(),
            };
            let session = self.browser_state.remote_copy.session.clone();
            let pane = self.browser_state.selected_pane.clone();
            let task = cx.background_executor().spawn(async move {
                herdr_client::tmux_daemon::PortForward::open(
                    source,
                    u32::from(port),
                    herdr_client::tmux_daemon::ForwardPolicy::default(),
                )
                .map(|forward| Box::new(forward) as Box<dyn Forwarded>)
                .map_err(|error| error.to_string())
            });
            cx.spawn(async move |view, cx| {
                let result = task.await;
                let _ = view.update(cx, |view, cx| {
                    let now = cx.background_executor().now();
                    view.port_forwards
                        .opened(generation, &key, result, &machine, session, pane, now);
                    view.refresh_picker(cx);
                    cx.notify();
                });
            })
            .detach();
        }
        #[cfg(not(unix))]
        let _ = (port, now);
        cx.notify();
    }

    /// The forwards started from `pane`, after its title, each with a stop
    /// button; `None` leaves the header as it is.
    pub(super) fn port_forward_header(
        &self,
        pane: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let session = self.browser_state.remote_copy.session.as_deref();
        let forwards = self.port_forwards.labels_for(session, pane);
        if forwards.is_empty() {
            return None;
        }
        use bezel_ui::widgets::Buttons as _;
        let theme = self.theme();
        let palette = super::design::palette(&theme);
        let ink = super::pane_chrome::header_ink(&theme);
        let mut row = div()
            .flex()
            .items_center()
            .gap(px(crate::lattice::TIGHT))
            .flex_1()
            .min_w_0()
            .child(
                div()
                    .min_w_0()
                    .flex_shrink(1.)
                    .truncate()
                    .text_color(ink.text)
                    .child(super::pane_chrome::label(&self.browser_state, pane)),
            );
        for (remote, text) in forwards {
            row = row
                .child(
                    div()
                        .flex_shrink(2.)
                        .min_w_0()
                        .truncate()
                        .text_color(ink.muted)
                        .debug_selector(move || format!("port-forward:{remote}"))
                        .child(text.clone()),
                )
                .child(
                    palette
                        .ghost(SharedString::from(format!("port-forward-stop-{remote}")))
                        .rounded(px(crate::lattice::size::PILL))
                        .role(Role::Button)
                        .aria_label(format!("Stop forward {text}"))
                        .debug_selector(move || format!("port-forward-stop:{remote}"))
                        .px(px(crate::lattice::TIGHT))
                        .text_color(ink.muted)
                        .child("×")
                        .on_click(cx.listener(move |view, _, _, cx| {
                            cx.stop_propagation();
                            view.port_forwards.stop(remote);
                            cx.notify();
                        })),
                );
        }
        Some(row.into_any_element())
    }
}

#[cfg(test)]
#[path = "port_forwards_tests.rs"]
mod tests;
