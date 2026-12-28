//! A session's menu, and its new name typed where the old one stands (#1156),
//! on a row of the sidebar or of Home's table.
use super::{SnapshotView, browser, browser_ui::Selection, design};
use crate::search_input::SearchInput;
use crate::tmux_snapshot::design::Notes as _;
use crate::{lattice, typography, typography::Typeset as _};
use bezel_ui::surface::Surfaced as _;
use gpui::{prelude::*, *};
use std::hash::{DefaultHasher, Hash, Hasher};

/// A released daemon can't rename a session for one of two that have it open.
pub(super) const OPEN_ELSEWHERE: &str =
    "It's also open in a terminal or on another device. Close it there first.";

const NOT_NOW: &str = "Couldn't rename it now. Try again.";

/// The same session has a row in both; only one of them is acted on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Place {
    Sidebar,
    Home,
}
pub(super) struct SessionEdit {
    request: u64,
    /// The session's key in the fleet.
    id: String,
    place: Place,
    step: Step,
}
enum Step {
    Menu {
        /// The pointer; from the keyboard the menu opens at the row.
        at: Option<Point<Pixels>>,
        lit: Option<usize>,
    },
    Name {
        input: Entity<SearchInput>,
        /// A name that can't be used, and why.
        refused: Option<(String, SharedString)>,
    },
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Act {
    Open,
    Rename,
    Favorite(bool),
}
impl Act {
    fn label(self) -> &'static str {
        match self {
            Self::Open => "Open",
            Self::Rename => "Rename",
            Self::Favorite(true) => "Add favorite",
            Self::Favorite(false) => "Remove favorite",
        }
    }
}
const MENU_WIDTH: f32 = 168.;

/// Opens the menu of session `id` where the pointer is.
pub(super) fn session_menu(
    id: String,
    place: Place,
    cx: &mut Context<SnapshotView>,
) -> impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static {
    cx.listener(move |view, event: &MouseDownEvent, _, cx| {
        cx.stop_propagation();
        view.open_session_menu(&id, place, Some(event.position), cx);
    })
}
impl SnapshotView {
    pub(super) fn fleet_session(
        &self,
        id: &str,
    ) -> Option<(&browser::fleet::Group, &browser::fleet::Session)> {
        (self.browser_state.fleet.as_ref()?.groups.iter()).find_map(|group| {
            let session = group.sessions.iter().find(|session| session.id == id)?;
            Some((group, session))
        })
    }
    /// The session is on a machine that answers.
    fn session_reached(&self, id: &str) -> bool {
        self.browser_commands.is_some()
            && self.presence.ready()
            && self.browser_state.request == self.browser_request
            && self
                .fleet_session(id)
                .is_some_and(|(_, session)| session.selection.is_some())
    }
    fn session_acts(&self, id: &str) -> Vec<Act> {
        let favorite = (self.fleet_session(id))
            .filter(|(_, session)| session.favorite_action.is_some())
            .map(|(_, session)| Act::Favorite(!session.favorite));
        [Act::Open, Act::Rename]
            .into_iter()
            .chain(favorite)
            .collect()
    }
    pub(super) fn open_session_menu(
        &mut self,
        id: &str,
        place: Place,
        at: Option<Point<Pixels>>,
        cx: &mut Context<Self>,
    ) {
        if !self.session_reached(id)
            || self.picker.is_some()
            || self.pane_actions.is_some()
            || self.pane_close.is_some()
            || self.about.is_some()
            || !self.marked.is_empty()
            || self.creating_session()
            || matches!(&self.session_edit, Some(edit) if matches!(edit.step, Step::Name { .. }))
        {
            return;
        }
        self.divider = None;
        self.clear_selection(cx);
        self.session_edit = Some(SessionEdit {
            request: self.browser_request,
            id: id.to_owned(),
            place,
            step: Step::Menu {
                at,
                lit: at.is_none().then_some(0),
            },
        });
        cx.notify();
    }
    /// The name becomes a field, with the name selected in it.
    pub(super) fn begin_session_rename(
        &mut self,
        id: &str,
        place: Place,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.session_reached(id) {
            return;
        }
        let Some(name) = self.fleet_session(id).map(|(_, s)| s.name.clone()) else {
            return;
        };
        self.discard_composition(cx);
        self.end_session_notice();
        let theme = self.theme();
        let input = cx.new(|cx| {
            let mut input = SearchInput::new(cx).with_max_bytes(400).for_tmux_name();
            input.set_placeholder("Session name", cx);
            input.set_appearance(crate::config::Config::default().ui, theme, cx);
            input.set_text_selected(&name, cx);
            input
        });
        input.read(cx).focus.clone().focus(window, cx);
        self.session_edit = Some(SessionEdit {
            request: self.browser_request,
            id: id.to_owned(),
            place,
            step: Step::Name {
                input,
                refused: None,
            },
        });
        cx.notify();
    }
    /// Types `name` in the open field, for tests and captures.
    #[cfg(any(test, feature = "visual-capture"))]
    pub(super) fn type_session_name(&mut self, name: &str, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(SessionEdit {
            step: Step::Name { input, .. },
            ..
        }) = &self.session_edit
        {
            input.update(cx, |input, cx| input.set_text_selected(name, cx));
        }
    }
    fn close_session_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.session_edit = None;
        self.discard_composition(cx);
        self.terminal_focus.focus(window, cx);
        cx.notify();
    }
    /// Drops what belongs to another view of the sessions.
    pub(super) fn refresh_session_edit(&mut self, cx: &mut Context<Self>) {
        self.refresh_renaming(cx);
        if let Some(edit) = &self.session_edit
            && (edit.request != self.browser_request || self.fleet_session(&edit.id).is_none())
        {
            self.session_edit = None;
            cx.notify();
        }
    }
    /// Why `name` can't be the name of session `id`.
    fn session_name_refused(&self, id: &str, name: &str) -> Option<SharedString> {
        use herdr_client::tmux_daemon::{NameFault, session_name_fault};
        if let Some(fault) = session_name_fault(name) {
            return Some(match fault {
                NameFault::Empty => "Type a name.".into(),
                NameFault::Unusable => "Use up to 80 characters.".into(),
                NameFault::OnlySemicolon => "A name can't be only a semicolon.".into(),
                NameFault::StartsWith(c) => format!("A name can't start with “{c}”.").into(),
                NameFault::Has(c) => format!("A name can't have “{c}” in it.").into(),
            });
        }
        let (group, session) = self.fleet_session(id)?;
        (group.sessions.iter())
            .any(|other| {
                other.id != id && other.server_id == session.server_id && other.name == name
            })
            .then(|| "Another session has this name.".into())
    }
    /// Sends the name that is typed. The field closes with it and the keys
    /// are the pane's again; a name that can't be sent keeps it open.
    pub(super) fn submit_session_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(SessionEdit {
            id,
            step: Step::Name { input, .. },
            ..
        }) = &self.session_edit
        else {
            return;
        };
        if input.read(cx).is_composing() {
            return;
        }
        let (id, name) = (id.clone(), input.read(cx).text().trim().to_owned());
        if (self.fleet_session(&id)).is_none_or(|(_, session)| session.name == name) {
            self.close_session_edit(window, cx);
            return;
        }
        let why = (self.session_name_refused(&id, &name))
            .or_else(|| (!self.send_session_name(&id, &name)).then(|| NOT_NOW.into()));
        match why {
            None => self.close_session_edit(window, cx),
            Some(why) => {
                if let Some(SessionEdit {
                    step: Step::Name { refused, .. },
                    ..
                }) = &mut self.session_edit
                {
                    *refused = Some((name, why));
                }
                cx.notify();
            }
        }
    }
    /// Something that isn't this app has session `id` open too, as far as this
    /// window knows: only of the one it shows.
    fn open_elsewhere(&self, id: &str) -> bool {
        let state = &self.browser_state;
        state.open_elsewhere
            && state.surface == browser::Surface::Workspace
            && (self.fleet_session(id))
                .is_some_and(|(_, session)| session.session_id == state.selected_session)
    }
    /// One at a time: the loop answers for the last one only.
    fn send_session_name(&mut self, id: &str, name: &str) -> bool {
        let command = browser::Command::RenameSession {
            id: id.to_owned(),
            name: name.to_owned(),
            elsewhere: self.open_elsewhere(id),
        };
        let sent = !self.renaming_any()
            && (self.browser_commands.as_ref())
                .is_some_and(|sender| sender.try_send(command).is_ok());
        if sent {
            // An older answer about this name is not this one's.
            self.browser_state.session_rename = None;
            self.name_sent(id.to_owned(), name.to_owned());
        }
        sent
    }
    fn session_act(&mut self, act: Act, window: &mut Window, cx: &mut Context<Self>) {
        let Some(edit) = self.session_edit.take() else {
            return;
        };
        let session = self.fleet_session(&edit.id).map(|(_, s)| s.clone());
        self.close_session_edit(window, cx);
        let Some(session) = session.filter(|_| edit.request == self.browser_request) else {
            return;
        };
        match act {
            Act::Rename => self.begin_session_rename(&edit.id, edit.place, window, cx),
            Act::Open => {
                if self.session_reached(&edit.id)
                    && let (Some(selection), Some(session_id)) =
                        (session.selection, session.session_id)
                {
                    self.select(
                        Selection::FleetSession {
                            selection,
                            session_id,
                        },
                        window,
                        cx,
                    );
                }
            }
            Act::Favorite(on) => {
                if let Some(action) = session.favorite_action {
                    let revision = self.preference_revision();
                    self.change_fleet_preference(edit.request, revision, &action, on, cx);
                }
            }
        }
    }
    pub(super) fn session_edit_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(edit) = &mut self.session_edit else {
            return;
        };
        let key = event.keystroke.key.as_str();
        match &mut edit.step {
            Step::Name { input, .. } => {
                if input.read(cx).is_composing() {
                    return;
                }
                match key {
                    "escape" => self.close_session_edit(window, cx),
                    "enter" => self.submit_session_name(window, cx),
                    _ => return,
                }
                // Held down, the key goes on in the pane that has the
                // keyboard now, and was never meant for it.
                if self.session_edit.is_none() {
                    self.typing.ignore_repeats(event);
                }
            }
            Step::Menu { lit, .. } => {
                let now = *lit;
                let acts = self.session_acts(&self.session_edit_id().unwrap_or_default());
                let last = acts.len() - 1;
                let next = match key {
                    "down" => Some(now.map_or(0, |at| if at == last { 0 } else { at + 1 })),
                    "up" => Some(now.map_or(last, |at| if at == 0 { last } else { at - 1 })),
                    "home" => Some(0),
                    "end" => Some(last),
                    _ => now,
                };
                match key {
                    "escape" => self.close_session_edit(window, cx),
                    "enter" | "space" if !event.is_held => {
                        if let Some(act) = now.and_then(|at| acts.get(at)).copied() {
                            self.session_act(act, window, cx);
                        }
                    }
                    _ => self.light_session_act(next, cx),
                }
            }
        }
        cx.stop_propagation();
        window.prevent_default();
    }
    fn session_edit_id(&self) -> Option<String> {
        self.session_edit.as_ref().map(|edit| edit.id.clone())
    }
    fn light_session_act(&mut self, at: Option<usize>, cx: &mut Context<Self>) {
        if let Some(SessionEdit {
            step: Step::Menu { lit, .. },
            ..
        }) = &mut self.session_edit
            && *lit != at
        {
            *lit = at;
            cx.notify();
        }
    }
    /// What the rows draw of this: part of the sidebar's key and the table's.
    pub(super) fn session_edit_key_part(&self) -> Option<u64> {
        let sent = self.renaming_key();
        if self.session_edit.is_none() && sent.is_none() {
            return None;
        }
        let mut hash = DefaultHasher::new();
        sent.hash(&mut hash);
        let Some(edit) = &self.session_edit else {
            return Some(hash.finish());
        };
        (&edit.id, edit.place).hash(&mut hash);
        match &edit.step {
            Step::Menu { at, lit } => {
                at.map(|at| (f32::from(at.x).to_bits(), f32::from(at.y).to_bits()))
                    .hash(&mut hash);
                lit.hash(&mut hash);
            }
            Step::Name { input, refused } => (input.entity_id(), refused).hash(&mut hash),
        }
        Some(hash.finish())
    }
    pub(super) fn session_edited(&self, id: &str, place: Place) -> bool {
        (self.session_edit.as_ref()).is_some_and(|edit| edit.id == id && edit.place == place)
    }
    /// The field in the place of the row's name, while it is typed.
    pub(super) fn session_name_field(
        &self,
        id: &str,
        place: Place,
        bezel: &bezel_theme::Theme,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let edit = (self.session_edit.as_ref()).filter(|_| self.session_edited(id, place))?;
        let Step::Name { input, refused } = &edit.step else {
            return None;
        };
        let text = input.read(cx).text().trim();
        let why = (refused.as_ref())
            .filter(|(name, _)| name == text)
            .map(|(_, why)| why.clone());
        Some(
            div()
                .id("session-name-field")
                .debug_selector(|| "session-name-field".into())
                .relative()
                .flex_1()
                .min_w_0()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                // As in a list of files: a click elsewhere keeps the name.
                .on_mouse_down_out(cx.listener(|view, _, window, cx| {
                    view.leave_session_name(window, cx);
                }))
                .child(input.clone())
                .children(why.map(|why| {
                    div().absolute().left_0().top_full().child(
                        deferred(
                            anchored()
                                .snap_to_window_with_margin(px(lattice::GAP))
                                .child(
                                    bezel_ui::popover::popover_card(bezel)
                                        .id("session-name-refused")
                                        .debug_selector(|| "session-name-refused".into())
                                        .role(Role::Alert)
                                        .aria_label(why.clone())
                                        .mt(px(lattice::TIGHT))
                                        .p(px(lattice::TIGHT))
                                        .max_w(px(280.))
                                        .typeset(typography::SMALL)
                                        .child(
                                            bezel
                                                .error_note(why)
                                                .mt_0()
                                                .px(px(lattice::GAP))
                                                .py(px(lattice::TIGHT)),
                                        )
                                        .surface(bezel, bezel.popover_surface),
                                ),
                        )
                        .with_priority(3),
                    )
                }))
                .into_any_element(),
        )
    }
    /// Another action begins: a name that was typed is saved, as a click
    /// elsewhere does, and a menu closes.
    pub(super) fn finish_session_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.session_edit.as_ref().map(|edit| &edit.step) {
            Some(Step::Name { .. }) => self.leave_session_name(window, cx),
            Some(Step::Menu { .. }) => self.close_session_edit(window, cx),
            None => {}
        }
    }
    /// The pointer went elsewhere: a good name is kept, any other dropped.
    /// One that can't be sent now says so where the person is by then.
    fn leave_session_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(SessionEdit {
            id,
            step: Step::Name { input, .. },
            ..
        }) = &self.session_edit
        else {
            return;
        };
        let (id, name) = (id.clone(), input.read(cx).text().trim().to_owned());
        let same = (self.fleet_session(&id)).is_none_or(|(_, session)| session.name == name);
        self.close_session_edit(window, cx);
        if !same
            && self.session_name_refused(&id, &name).is_none()
            && !self.send_session_name(&id, &name)
        {
            self.say_not_renamed(&id, NOT_NOW, cx);
        }
    }
    /// The row's open menu, over everything else.
    pub(super) fn session_menu_layer(
        &self,
        id: &str,
        place: Place,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let edit = (self.session_edit.as_ref()).filter(|_| self.session_edited(id, place))?;
        let Step::Menu { at, lit } = &edit.step else {
            return None;
        };
        let theme = super::glass_ink::on_regular_glass(bezel_theme::Theme::of(cx));
        let outlined = self.outlines();
        let rows = self
            .session_acts(id)
            .into_iter()
            .enumerate()
            .map(|(n, act)| {
                design::menu_row(&theme, *lit == Some(n), outlined)
                    .id(("session-menu", n))
                    .debug_selector(move || format!("session-menu/{}", act.label()))
                    .role(Role::MenuItem)
                    .aria_label(act.label())
                    .on_mouse_move(cx.listener(move |view, _, _, cx| {
                        view.light_session_act(Some(n), cx);
                    }))
                    .on_click(cx.listener(move |view, _, window, cx| {
                        cx.stop_propagation();
                        view.session_act(act, window, cx);
                    }))
                    .child(act.label())
            });
        let card = bezel_ui::popover::popover_card(&theme)
            .id("session-menu")
            .debug_selector(|| "session-menu".into())
            .role(Role::Menu)
            .occlude()
            .typeset(typography::LABEL)
            .p(px(lattice::TIGHT))
            .flex()
            .flex_col()
            .min_w(px(MENU_WIDTH))
            .on_mouse_down_out(cx.listener(|view, _, window, cx| {
                view.close_session_edit(window, cx);
                cx.stop_propagation();
            }))
            .children(rows)
            .surface(&theme, theme.popover_surface);
        let place = anchored().snap_to_window_with_margin(px(lattice::GAP));
        let place = match at {
            Some(at) => place.position(*at),
            None => place,
        };
        Some(
            div()
                .absolute()
                .left(px(lattice::INSET))
                .top_full()
                .child(deferred(place.child(card)).with_priority(3))
                .into_any_element(),
        )
    }
}

/// Two sessions on this Mac that answer, `fleet-a` and `fleet-b`.
#[cfg(test)]
pub(super) fn fleet_for_test() -> browser::fleet::Fleet {
    let session = |id: &str, name: &str| {
        serde_json::json!({"id": id, "name": name, "sessionId": id, "serverId": "server-local",
            "paneCount": 1, "selection": format!("open-{id}")})
    };
    let fleet = serde_json::json!({
        "groups": [{"id": "local", "label": "This Mac", "state": "ready", "conflict": false,
            "sessions": [session("fleet-a", "api"), session("fleet-b", "notes")],
            "omittedSessions": 0, "servers": [{"id": "server-local", "label": "Default",
            "state": "online", "generation": "generation-a", "selection": "local-server"}]}],
        "omittedGroups": 0
    });
    serde_json::from_value(fleet).unwrap_or_else(|error| panic!("fleet fixture: {error}"))
}
#[cfg(test)]
#[path = "session_edit_tests.rs"]
mod tests;
