//! A session with more panes than the native stream carries can't be opened
//! here. Home stays live with the rest of its sessions and a notice that names
//! the session and says what to do instead (#754 follow-up).
use super::*;
use crate::tmux_snapshot::browser::{NATIVE_STREAM_MAX_PANES, too_many_panes};
use herdr_client::tmux_daemon::{Error as DaemonError, InventoryWindow};

/// The most panes a daemon lists for one session
/// (`TERMINAL_RUNTIME_INVENTORY_MAX_PANES` in the contracts).
const SESSION_MAX_PANES: u64 = 256;
/// The most windows a daemon before [`WINDOWS_SINCE`] shows on a stream. It
/// closes a stream of a session with more, each time it is opened (#1041).
const OLD_MAX_WINDOWS: u64 = 24;
/// The first daemon release that shows 256 windows. Not yet set by a release:
/// the PM confirms it when the daemon side ships.
const WINDOWS_SINCE: [u64; 3] = [2, 9, 33];
/// Whether a daemon of this version shows more than [`OLD_MAX_WINDOWS`]. Its
/// major, minor and patch numbers decide: a beta of 2.9.34 or a build of
/// 2.9.33 shows them too.
fn shows_many_windows(version: Option<&str>) -> bool {
    version
        .and_then(|v| v.split(['-', '+']).next())
        .and_then(|v| v.split('.').map(|part| part.parse().ok()).collect())
        .is_some_and(|parts: Vec<u64>| parts.len() == 3 && parts[..] >= WINDOWS_SINCE[..])
}

impl Local {
    /// Refuses to open a session whose catalog pane count is already over the
    /// limit, before anything is sent to the daemon. Any open attempt clears
    /// the previous notice.
    pub(super) fn pane_limit_refused(&mut self, request: u64, key: &str) -> Result<bool, Error> {
        self.state.home_notice = None;
        if self.state.surface != Surface::Home {
            return Ok(false);
        }
        let Some((label, count, largest)) = self.state.sessions.iter().find_map(|choice| {
            let count = choice
                .pane_count
                .filter(|c| too_many_panes(*c, choice.largest_window))?;
            let largest = choice.largest_window.filter(|c| *c > 0);
            (choice.id == key).then(|| (choice.label.clone(), count, largest))
        }) else {
            return Ok(false);
        };
        self.state.request = request;
        self.state.home_notice = Some(self.too_many_panes(&label, count, largest));
        self.publish()?;
        Ok(true)
    }
    /// Refuses to open a session with a name that no released daemon can write
    /// in a tmux command. It would look like a connection that never comes.
    pub(super) fn name_refused(&mut self, request: u64, target: &Target) -> Result<bool, Error> {
        use herdr_client::tmux_daemon::{NameFault, plain_session_name, session_cannot_open};
        let Some((name, fault)) = (self.sessions.tmux_names.get(&target.live))
            .and_then(|name| Some((name.clone(), session_cannot_open(name)?)))
        else {
            return Ok(false);
        };
        let why = match fault {
            NameFault::StartsWith(c) => format!("starts with “{c}”"),
            NameFault::Has(c) => format!("has “{c}” in it"),
            _ => return Ok(false),
        };
        // A daemon finds the session to rename by its name, and not that one.
        let place = match name.starts_with('$') {
            true => format!(" with tmux {}", self.attach_place()),
            false => String::new(),
        };
        let name = plain_session_name(&name);
        let notice = format!(
            "“{name}” can't be opened here, because its name {why}. Rename it{place}, then open it."
        );
        self.state.request = request;
        if self.state.surface == Surface::Home {
            self.state.home_notice = Some(notice);
            self.publish()?;
        } else {
            self.home_with_notice(notice)?;
        }
        Ok(true)
    }
    /// Checks the panes an open returned. `None` lets the open continue. Over
    /// the limit, it goes back to a freshly loaded Home with the notice, the
    /// same as Refresh, so every other session stays usable.
    /// `windows` are the session's windows when the daemon streams one window
    /// (#806): `panes` are then over the limit only when no window fits.
    pub(super) fn pane_limit_exceeded(
        &mut self,
        target: &Target,
        panes: &[String],
        windows: Option<&[InventoryWindow]>,
    ) -> Option<Result<(), Error>> {
        if panes.is_empty() {
            return Some(self.unavailable("Session exceeds the native stream pane limit"));
        }
        let count = u64::try_from(panes.len()).unwrap_or(u64::MAX);
        if count <= NATIVE_STREAM_MAX_PANES {
            return None;
        }
        let largest = windows
            .and_then(|windows| windows.iter().map(|window| window.panes.len()).max())
            .map(|largest| u64::try_from(largest).unwrap_or(u64::MAX));
        let label = self.limit_label(target);
        Some(self.home_with_notice(self.too_many_panes(&label, count, largest)))
    }
    /// Checks the windows an open returned against what this daemon can show.
    /// `None` lets the open continue. A stream of the whole session has too
    /// few panes to have too many windows.
    pub(super) fn window_limit_exceeded(
        &mut self,
        target: &Target,
        windows: Option<&[InventoryWindow]>,
    ) -> Option<Result<(), Error>> {
        let count = u64::try_from(windows?.len()).unwrap_or(u64::MAX);
        self.too_many_windows(count)
            .then(|| self.home_with_notice(self.window_notice(target, count)))
    }
    /// Whether this daemon cannot show a session of `count` windows.
    fn too_many_windows(&self, count: u64) -> bool {
        count > OLD_MAX_WINDOWS && !shows_many_windows(self.service_version.as_deref())
    }
    fn window_notice(&self, target: &Target, count: u64) -> String {
        let label = self.limit_label(target);
        let update = if self.machine_id == "local" {
            "Update tmux-ide".to_string()
        } else {
            format!("Update tmux-ide on {}", self.machine_label)
        };
        let place = self.attach_place();
        format!(
            "“{label}” has {count} windows. This version of tmux-ide opens sessions with up to \
             {OLD_MAX_WINDOWS}. {update}, close windows until it has {OLD_MAX_WINDOWS} or fewer, \
             or attach to it with tmux {place}."
        )
    }
    /// An open the daemon refused for what the session is, so that asking again
    /// changes nothing: it shares windows with another session, or it is too
    /// large. A daemon that has a word for too large answers 413. One before
    /// [`WINDOWS_SINCE`] answers 503 for too many windows, and 400 or 503 for
    /// too many panes, each time it is asked. It answers those for other
    /// reasons too, so the last catalog decides. Any other status has its own
    /// reason and message.
    /// `None` when that is not why: the failure is then handled as any other.
    pub(super) fn open_refused_for_good(
        &mut self,
        stage: &Stage,
        error: &DaemonError,
    ) -> Option<Result<(), Error>> {
        let (Stage::Open { target, .. } | Stage::AgentOpen { target, .. }) = stage else {
            return None;
        };
        let status = match error {
            // A session that was open may only share a window for a while
            // (#1173): its recovery goes on, with its last picture on screen.
            DaemonError::SharesWindows if self.reconnect_waits_for_shared() => return None,
            DaemonError::SharesWindows => {
                return Some(self.home_with_notice(self.shared_windows_notice(target)));
            }
            DaemonError::RequestStatus(status @ (400 | 413 | 503)) => *status,
            _ => return None,
        };
        let count = (self.state.sessions.iter())
            .find(|choice| choice.id == target.live)
            .and_then(|choice| choice.pane_count)
            .filter(|count| *count > SESSION_MAX_PANES);
        if status != 413 && count.is_none() {
            let windows = self.listed_windows(target).filter(|_| status == 503)?;
            return self
                .too_many_windows(windows)
                .then(|| self.home_with_notice(self.window_notice(target, windows)));
        }
        let label = self.limit_label(target);
        // The list may be older than the session's last panes.
        let panes = count.map_or_else(
            || format!("more than {SESSION_MAX_PANES} panes"),
            |count| format!("{count} panes"),
        );
        let place = self.attach_place();
        Some(self.home_with_notice(format!(
            "“{label}” has {panes}. Tmux IDE opens sessions with up to {SESSION_MAX_PANES}. \
             Close panes until it has {SESSION_MAX_PANES} or fewer, or attach to it with tmux \
             {place}."
        )))
    }
    fn shared_windows_notice(&self, target: &Target) -> String {
        let label = self.limit_label(target);
        let place = self.attach_place();
        format!(
            "“{label}” shares windows with another tmux session. Tmux IDE can't show a session \
             like that yet. Attach to it with tmux {place}."
        )
    }
    /// The session's window count in the last catalog.
    fn listed_windows(&self, target: &Target) -> Option<u64> {
        let fleet = self.state.fleet.as_ref()?;
        (fleet.groups.iter().flat_map(|group| &group.sessions))
            .find(|session| session.session_id.as_ref() == Some(&target.live))?
            .window_count
    }
    /// Back to a freshly loaded Home that says why. Nothing opens the session
    /// again but the user.
    fn home_with_notice(&mut self, notice: String) -> Result<(), Error> {
        self.home(self.state.request)?;
        self.state.home_notice = Some(notice);
        self.publish()
    }
    fn limit_label(&self, target: &Target) -> String {
        (self.state.sessions.iter())
            .find(|choice| choice.id == target.live)
            .map_or_else(|| "This session".into(), |choice| choice.label.clone())
    }
    /// No single command attaches reliably: a managed install's tmux is
    /// bundled off PATH, and the session's server may not be on tmux's
    /// default socket. So a notice names the machine, not a command.
    fn attach_place(&self) -> String {
        if self.machine_id == "local" {
            "in Terminal".into()
        } else {
            format!("in a terminal on {}", self.machine_label)
        }
    }
    /// Home's own trouble outranks the notice: once Home reconnects or stops
    /// on a fault, the notice is dropped for good so the strip says what is
    /// happening now. Session recovery needs no arm here: every open clears
    /// the notice, and a refused recovery ends (`reconnect_catalog`).
    pub(super) fn pane_limit_superseded(&mut self) {
        if self.home.active() || self.home.fault().is_some() {
            self.state.home_notice = None;
        }
    }
    fn too_many_panes(&self, label: &str, count: u64, largest_window: Option<u64>) -> String {
        let place = self.attach_place();
        if let Some(largest) = largest_window {
            return format!(
                "The largest window of “{label}” has {largest} panes. This app opens \
                 windows with up to {NATIVE_STREAM_MAX_PANES}. Close panes in that window \
                 until it has {NATIVE_STREAM_MAX_PANES} or fewer, or attach to it with tmux \
                 {place}."
            );
        }
        format!(
            "“{label}” has {count} panes. This app opens sessions with up to \
             {NATIVE_STREAM_MAX_PANES}. Close panes until it has {NATIVE_STREAM_MAX_PANES} \
             or fewer, or attach to it with tmux {place}."
        )
    }
}
