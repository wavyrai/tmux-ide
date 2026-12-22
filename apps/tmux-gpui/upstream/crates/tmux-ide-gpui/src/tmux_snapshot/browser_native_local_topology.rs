//! Metadata from the authenticated native terminal controller, never cell transport.
use super::*;
use crate::tmux_snapshot::browser::NameSource;
use herdr_client::{
    tmux_daemon::InventoryWindow,
    tmux_topology::{Layout, LayoutPane},
};
use std::collections::BTreeSet;

impl Local {
    pub(super) fn native_catalog(&mut self, command: Command) -> Result<(), Error> {
        let Command::NativeTerminalCatalog {
            version,
            id,
            request,
            pane,
            live_session_id,
            generation,
            presence_revision,
            layouts,
            issued: stream_panes,
        } = command
        else {
            return Ok(());
        };
        if version != 1
            || self.state.surface != Surface::Workspace
            || request != self.state.request
            || presence_revision != self.presence_revision
            || self.state.selected_session.as_ref() != Some(&live_session_id)
            || !self.active.as_ref().is_some_and(|route| {
                route.id == id
                    && route.request == request
                    && route.target.live == live_session_id
                    && route.target.scope.generation == generation
            })
            || layouts.len() > 256
        {
            return Ok(());
        }
        // A stream that follows pane changes in place names its own pane set:
        // this side's list (the next lease, the pane choices) follows it.
        // Also behind other windows (PM, 17 Nov: a pane closed elsewhere stayed
        // listed until the window was activated). The labels below wait for
        // the front, as before.
        // #806: a window stream's layout shows every window; its own pane set
        // is the route's, and `state.panes` lists every window's panes.
        let window_panes = (self.active.as_ref())
            .filter(|route| route.window.is_some())
            .map(|route| route.window_panes.clone());
        // #1007: what the follow changed is published even when the labels
        // below are not taken, or match the list the follow already trimmed.
        let mut followed_change = false;
        if let Some(stream_panes) = &stream_panes {
            let before = (self.state.panes.clone(), self.state.selected_pane.clone());
            let followed = if window_panes.is_some() {
                self.follow_window_panes(stream_panes, &pane)
            } else {
                self.follow_stream_panes(stream_panes, &pane)
            };
            if !followed {
                return Ok(());
            }
            self.forget_closed_panes(&layouts, stream_panes);
            followed_change =
                before != (self.state.panes.clone(), self.state.selected_pane.clone());
        }
        if !self.foreground || self.state.selected_pane.as_ref() != Some(&pane) {
            return self.publish_if(followed_change);
        }
        // The terminal controller already validated topology and revisions. The
        // metadata boundary additionally requires exactly its issued pane set;
        // a delayed or partial roster must not add/remove selection authority.
        // Followed above: the route's set may have just changed.
        let window_panes = (self.active.as_ref())
            .filter(|route| route.window.is_some())
            .map(|route| route.window_panes.clone());
        let window_route = window_panes.is_some();
        let issued: BTreeSet<_> = match &window_panes {
            Some(panes) => panes.iter().map(String::as_str).collect(),
            None => self.state.panes.iter().map(|p| p.id.as_str()).collect(),
        };
        let issued_len = window_panes
            .as_ref()
            .map_or(self.state.panes.len(), Vec::len);
        if issued.is_empty() || issued.len() > 24 || issued.len() != issued_len {
            return self.publish_if(followed_change);
        }
        let mut received = BTreeSet::new();
        for window in &layouts {
            for row in &window.panes {
                if let Some(id) = row.pane.as_deref()
                    && ((!window_route && !issued.contains(id)) || !received.insert(id))
                {
                    return self.publish_if(followed_change);
                }
            }
        }
        // A whole-session stream's layout shows exactly its panes; a window
        // stream's shows its own panes and every other window's.
        if if window_route {
            !issued.is_subset(&received)
        } else {
            received != issued
        } {
            return self.publish_if(followed_change);
        }
        let issued = if window_route { received } else { issued };
        let mut choices = Vec::with_capacity(issued.len());
        let mut readers = BTreeMap::new();
        let mut plain_browsers = BTreeSet::new();
        let mut chats = BTreeMap::new();
        let mut remaining = issued;
        for window in &layouts {
            let Some(window_id) = &window.semantic_window_id else {
                continue;
            };
            for row in &window.panes {
                let Some(id) = row.pane.as_deref() else {
                    continue;
                };
                if !remaining.remove(id) {
                    continue;
                }
                if let Some(reader) = &row.reader {
                    readers.insert(id.to_owned(), reader.name.clone());
                }
                if let Some(chat) = &row.chat {
                    chats.insert(id.to_owned(), chat.clone());
                }
                if row.browser_kind == Some(herdr_client::tmux_topology::BrowserKind::Plain) {
                    plain_browsers.insert(id.to_owned());
                }
                let (label, display_name_source) = self.pane_name(row, id);
                choices.push(Choice {
                    id: id.into(),
                    label,
                    pane_count: None,
                    window_id: Some(window_id.clone()),
                    browser_icon: row.browser_icon.clone(),
                    display_name_source,
                    window_label: Some(clean(window.window_name.as_deref(), "Window")),
                    largest_window: None,
                });
            }
        }
        // Preserve original inventory order when topology has no window identity.
        for old in &self.state.panes {
            if remaining.contains(old.id.as_str())
                && let Some(row) = (layouts.iter().flat_map(|window| &window.panes))
                    .find(|row| row.pane.as_deref() == Some(&old.id))
            {
                let (label, display_name_source) = self.pane_name(row, &old.id);
                choices.push(Choice {
                    label,
                    display_name_source,
                    ..Choice::unnamed_pane(old.id.clone())
                });
            }
        }
        if lists_every_pane(&layouts) {
            self.listed_panes.clear();
        } else {
            // The panes a zoomed window hides leave the list, not the session.
            self.remember_panes();
        }
        let readers_changed = readers != self.state.reader_panes
            || plain_browsers != self.state.plain_browsers
            || chats != self.state.chat_panes;
        self.state.reader_panes = readers;
        self.state.plain_browsers = plain_browsers;
        self.state.chat_panes = chats;
        if choices == self.state.panes
            && self.state.session_catalog_complete
            && !readers_changed
            && !followed_change
        {
            return Ok(());
        }
        self.state.panes = choices;
        self.state.session_catalog_complete = true;
        self.publish()
    }
}

impl Local {
    /// Keeps the panes listed now for the streams that follow.
    pub(super) fn remember_panes(&mut self) {
        let listed = self.state.panes.iter();
        (self.listed_panes).extend(listed.map(|pane| (pane.id.clone(), pane.clone())));
    }
    /// Forgets the panes that closed: neither a layout of the whole session nor
    /// the stream's own set, which can be newer, has them. Their ids can come
    /// back on other panes.
    fn forget_closed_panes(&mut self, layouts: &[Layout], stream_panes: &[String]) {
        if !lists_every_pane(layouts) {
            return;
        }
        let open: BTreeSet<&str> = (layouts.iter().flat_map(|window| &window.panes))
            .filter_map(|row| row.pane.as_deref())
            .chain(stream_panes.iter().map(String::as_str))
            .collect();
        self.listed_panes.retain(|id, _| open.contains(id.as_str()));
        (self.state.panes).retain(|pane| open.contains(pane.id.as_str()));
    }
    /// Takes the window from each kept pane that `windows` has in another one.
    pub(super) fn unplace_moved_panes(&mut self, windows: &[InventoryWindow]) {
        for window in windows {
            for id in &window.panes {
                if let Some(pane) = self.listed_panes.get_mut(id)
                    && pane.window_id.as_ref() != Some(&window.id)
                {
                    pane.window_id = None;
                    pane.window_label = None;
                }
            }
        }
    }
    /// Pane `id` as last listed, or as a pane without a name.
    pub(super) fn listed_pane(&self, id: &str) -> Choice {
        (self.listed_panes.get(id).cloned()).unwrap_or_else(|| Choice::unnamed_pane(id.to_owned()))
    }
    /// The name a layout gives pane `id` and where it came from. The daemon
    /// sends none for a pane it has not read yet: the known name stays.
    fn pane_name(&self, row: &LayoutPane, id: &str) -> (String, Option<NameSource>) {
        let name = clean(row.display_name.as_deref(), "");
        if !name.is_empty() {
            return (name, row.display_name_source.map(name_source));
        }
        let known = (self.state.panes.iter().find(|pane| pane.id == id).cloned())
            .unwrap_or_else(|| self.listed_pane(id));
        (known.label, known.display_name_source)
    }
    fn publish_if(&mut self, changed: bool) -> Result<(), Error> {
        if changed { self.publish() } else { Ok(()) }
    }
    /// Takes the pane set of a stream that followed a pane change in place
    /// (capability 119). Panes that stayed keep their entry and order; added
    /// ones are appended until the layout names them. The selected pane moves
    /// to `selected` only when the one this side holds left the stream: a
    /// selection the user made travels by its own acknowledgement. `false`
    /// when the set is not one a stream can have.
    fn follow_stream_panes(&mut self, stream_panes: &[String], selected: &str) -> bool {
        let unique: BTreeSet<&str> = stream_panes.iter().map(String::as_str).collect();
        if stream_panes.is_empty()
            || stream_panes.len() > 24
            || unique.len() != stream_panes.len()
            || !unique.contains(selected)
        {
            return false;
        }
        if (self.state.selected_pane.as_deref()).is_none_or(|held| !unique.contains(held)) {
            self.state.selected_pane = Some(selected.to_owned());
        }
        // The stream carries the whole session: a pane that leaves it closed.
        let (mut panes, closed): (Vec<_>, Vec<_>) = std::mem::take(&mut self.state.panes)
            .into_iter()
            .partition(|choice| unique.contains(choice.id.as_str()));
        for pane in closed {
            self.listed_panes.remove(&pane.id);
        }
        for id in stream_panes {
            if !panes.iter().any(|choice| &choice.id == id) {
                panes.push(self.listed_pane(id));
            }
        }
        self.state.panes = panes;
        true
    }
    /// The window-stream form of `follow_stream_panes` (#806): the stream's
    /// pane set is the route's; `state.panes` keeps every window's panes and
    /// gains a pane added to this window until the layout labels it.
    fn follow_window_panes(&mut self, stream_panes: &[String], selected: &str) -> bool {
        let unique: BTreeSet<&str> = stream_panes.iter().map(String::as_str).collect();
        let Some(route) = self.active.as_mut() else {
            return false;
        };
        if stream_panes.is_empty()
            || stream_panes.len() > 24
            || unique.len() != stream_panes.len()
            || !unique.contains(selected)
        {
            return false;
        }
        route.window_panes = stream_panes.to_vec();
        if (self.state.selected_pane.as_deref()).is_none_or(|held| !unique.contains(held)) {
            self.state.selected_pane = Some(selected.to_owned());
        }
        for id in stream_panes {
            if !self.state.panes.iter().any(|choice| &choice.id == id) {
                self.state.panes.push(self.listed_pane(id));
            }
        }
        true
    }
}

/// Whether `layouts` show every pane of the session. The daemon sends all of
/// its windows at once, but a zoomed window shows one pane only.
fn lists_every_pane(layouts: &[Layout]) -> bool {
    !layouts.is_empty()
        && (layouts.iter())
            .all(|window| !window.zoomed && window.panes.iter().all(|row| row.pane.is_some()))
}

fn name_source(source: herdr_client::tmux_topology::DisplayNameSource) -> NameSource {
    use herdr_client::tmux_topology::DisplayNameSource as Wire;
    match source {
        Wire::Manual => NameSource::Manual,
        Wire::Agent => NameSource::Agent,
        Wire::Process => NameSource::Process,
        Wire::Title => NameSource::Title,
        Wire::Generated => NameSource::Generated,
    }
}

fn clean(value: Option<&str>, fallback: &str) -> String {
    let clean: String = value
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let clean = clean.trim();
    let value = if clean.is_empty() { fallback } else { clean };
    let mut end = value.len().min(512);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].into()
}
