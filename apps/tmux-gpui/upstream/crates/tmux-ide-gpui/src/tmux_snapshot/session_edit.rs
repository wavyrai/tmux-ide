//! A session's menu, and its new name typed where the old one stands (#1156),
//! on a row of the sidebar or of Home's table.
use super::{SnapshotView, browser, browser_ui::Selection, design};
use crate::search_input::SearchInput;
use crate::tmux_snapshot::design::Notes as _;
use crate::{lattice, typography, typography::Typeset as _};
use bezel_ui::surface::Surfaced as _;
use browser::RenamePhase;
use gpui::{prelude::*, *};
use std::hash::{DefaultHasher, Hash, Hasher};

/// A daemon can't rename a session for one of two that have it open.
pub(super) const OPEN_ELSEWHERE: &str =
    "It's also open in a terminal or on another device. Close it there first.";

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
        /// The name that was sent and has no answer yet.
        sent: Option<String>,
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
    fn fleet_session(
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
        let theme = self.theme();
        let input = cx.new(|cx| {
            let mut input = SearchInput::new(cx).with_max_bytes(400);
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
                sent: None,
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
    /// Drops what belongs to another view of the sessions, and takes the
    /// answer to a name that was sent.
    pub(super) fn refresh_session_edit(&mut self, cx: &mut Context<Self>) {
        let Some(edit) = &self.session_edit else {
            return;
        };
        if edit.request != self.browser_request || self.fleet_session(&edit.id).is_none() {
            self.session_edit = None;
            cx.notify();
            return;
        }
        let answer = (self.browser_state.session_rename.clone()).filter(|r| r.id == edit.id);
        let Some(SessionEdit {
            step: Step::Name { refused, sent, .. },
            ..
        }) = &mut self.session_edit
        else {
            return;
        };
        let Some(answer) = answer.filter(|answer| sent.as_ref() == Some(&answer.name)) else {
            return;
        };
        match answer.phase {
            RenamePhase::Pending => return,
            RenamePhase::Done => self.session_edit = None,
            RenamePhase::Failed(why) => {
                *sent = None;
                *refused = Some((answer.name, why.into()));
            }
        }
        cx.notify();
    }
    /// Why `name` can't be the name of session `id`.
    fn session_name_refused(&self, id: &str, name: &str) -> Option<&'static str> {
        if name.is_empty() {
            return Some("Type a name.");
        }
        if name.contains(['.', ':']) {
            return Some("A name can't have a dot or a colon.");
        }
        if !herdr_client::tmux_daemon::valid_session_name(name) {
            return Some("Use up to 80 characters, and don't start with a hyphen.");
        }
        let (group, session) = self.fleet_session(id)?;
        let open = self.browser_state.surface == browser::Surface::Workspace
            && self.browser_state.selected_session == session.session_id;
        if open && self.browser_state.open_elsewhere {
            return Some(OPEN_ELSEWHERE);
        }
        (group.sessions.iter())
            .any(|other| {
                other.id != id && other.server_id == session.server_id && other.name == name
            })
            .then_some("Another session has this name.")
    }
    pub(super) fn submit_session_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(SessionEdit {
            id,
            step: Step::Name { input, sent, .. },
            ..
        }) = &self.session_edit
        else {
            return;
        };
        if sent.is_some() || input.read(cx).is_composing() {
            return;
        }
        let (id, name) = (id.clone(), input.read(cx).text().trim().to_owned());
        if (self.fleet_session(&id)).is_none_or(|(_, session)| session.name == name) {
            self.close_session_edit(window, cx);
            return;
        }
        let command = browser::Command::RenameSession {
            id: id.clone(),
            name: name.clone(),
        };
        let why = self.session_name_refused(&id, &name).or_else(|| {
            let sent = (self.browser_commands.as_ref())
                .is_some_and(|sender| sender.try_send(command).is_ok());
            (!sent).then_some("Couldn't rename it now. Try again.")
        });
        if why.is_none() {
            // An older answer about this name is not this one's.
            self.browser_state.session_rename = None;
        }
        if let Some(SessionEdit {
            step: Step::Name { refused, sent, .. },
            ..
        }) = &mut self.session_edit
        {
            *refused = why.map(|why| (name.clone(), why.into()));
            *sent = why.is_none().then_some(name);
        }
        cx.notify();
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
        let edit = self.session_edit.as_ref()?;
        let mut hash = DefaultHasher::new();
        (&edit.id, edit.place).hash(&mut hash);
        match &edit.step {
            Step::Menu { at, lit } => {
                at.map(|at| (f32::from(at.x).to_bits(), f32::from(at.y).to_bits()))
                    .hash(&mut hash);
                lit.hash(&mut hash);
            }
            Step::Name {
                input,
                refused,
                sent,
            } => (input.entity_id(), refused, sent).hash(&mut hash),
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
        let Step::Name {
            input,
            refused,
            sent,
        } = &edit.step
        else {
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
                .when(sent.is_some(), |field| field.opacity(0.6))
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
                                        .debug_selector(|| "session-name-refused".into())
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
    fn leave_session_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let good = match &self.session_edit {
            Some(SessionEdit {
                id,
                step: Step::Name { input, sent, .. },
                ..
            }) => {
                let name = input.read(cx).text().trim().to_owned();
                sent.is_some() || self.session_name_refused(id, &name).is_none()
            }
            _ => return,
        };
        match good {
            true => self.submit_session_name(window, cx),
            false => self.close_session_edit(window, cx),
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
