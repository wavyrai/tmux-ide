//! Pane panels (#865): native surfaces the app draws over a pane's card, in
//! place of the program running in it. The Markdown reader is one kind; the
//! chat pane (#895) is meant to be the second.
//!
//! A kind is registered once, in [`KINDS`]. The host here does the rest for
//! every kind alike:
//!
//! - Placement: each panel covers its card's content area, follows a divider
//!   drag's preview, and reaches the canvas's right or bottom edge when its
//!   card does, so it reflows with the window before tmux answers a resize.
//! - Input: a pane a panel paints over takes no key, paste, queued input or
//!   IME text. This holds from the publication alone, before a body is
//!   mounted, and whatever the kind's own key handler does
//!   ([`SnapshotView::panel_owns_input`]).
//! - Rendering: each body is its own entity, mounted with the vendored GPUI's
//!   `cached_isolated`. A terminal frame replays it; it renders again only
//!   when it notifies itself, when its bounds change, or on the frame its
//!   [`Panel::sync`] reports a change, when it is drawn afresh.
//! - Teardown: a panel is dropped as soon as no kind claims its pane.
use super::{SnapshotView, browser, browser_ui::Selection};
use crate::config::Theme;
use gpui::{prelude::*, *};
#[cfg(any(test, feature = "visual-capture"))]
use std::any::Any;
use std::collections::BTreeMap;

/// Every panel kind, in the order they are asked about a pane.
const KINDS: &[&dyn PanelKind] = &[
    &super::reader::Kind,
    &super::chat::Kind,
    &super::new_pane::Kind,
];

/// What a kind does with a pane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::tmux_snapshot) enum Claim {
    /// Drawn over the pane, which takes none of the pane's input.
    Painted,
    /// The panel and its state are kept, but the pane shows its terminal
    /// (a reader whose reads keep failing).
    Kept,
}

/// One kind of panel. A kind holds no state: what it shows comes from the
/// worker's publication, and per-pane state lives in its [`Panel`]s.
pub(in crate::tmux_snapshot) trait PanelKind {
    fn name(&self) -> &'static str;
    /// What this kind does with `pane` now. The first kind that claims a
    /// pane in [`KINDS`] owns it.
    fn claim(&self, pane: &str, state: &browser::State) -> Option<Claim>;
    /// The pane header's icon while it is painted.
    fn icon(&self, pane: &str, state: &browser::State) -> &'static str;
    /// The panel for a pane this kind just claimed.
    fn open(&self, pane: &str, host: WeakEntity<SnapshotView>, cx: &mut App) -> Box<dyn Panel>;
}

/// What a panel may use of the window it is drawn in.
pub(in crate::tmux_snapshot) struct Host<'a> {
    pub theme: &'a Theme,
    /// The terminal's focus, which a panel without its own field keeps.
    pub focus: &'a FocusHandle,
}

/// One open panel over one pane.
pub(in crate::tmux_snapshot) trait Panel {
    fn kind(&self) -> &'static str;
    /// Takes the latest publication and theme. True when the body shows
    /// something new: the host then draws it afresh on this frame. A
    /// change that starts in the body (a click, a scroll, a key) notifies
    /// the body's entity instead.
    fn sync(&mut self, state: &browser::State, theme: &Theme, cx: &mut App) -> bool;
    /// Whether surfaces have outlines (Increase Contrast). True when the body
    /// must draw afresh for it.
    fn outline(&mut self, _: bool, _: &mut App) -> bool {
        false
    }
    /// Whether a picker, a menu or a dialog lies over the window's panes. True
    /// when the body must draw afresh for it.
    fn cover(&mut self, _: bool, _: &mut App) -> bool {
        false
    }
    /// The body: its own entity, drawn inside the host's opaque shell.
    fn body(&self) -> AnyView;
    /// The pane header's contents, in place of the default title.
    fn header(&self, host: &Host, cx: &mut App) -> Option<AnyElement>;
    /// A key while this pane is selected and the terminal's focus holds the
    /// keyboard. True when it was used. Whatever it returns, the host
    /// swallows every key without ⌘, and ⌘V. While the panel's own
    /// [`Panel::focus`] holds the keyboard, keys go there instead.
    fn key(&mut self, event: &KeyDownEvent, host: &Host, window: &mut Window, cx: &mut App)
    -> bool;
    /// Another panel took a key.
    fn yield_input(&mut self, _: &mut App) {}
    /// Where a click in the body puts the focus. `None` keeps the terminal's
    /// focus, so keys arrive through [`Panel::key`].
    fn focus(&self, _: &App) -> Option<FocusHandle> {
        None
    }
    /// Whether one of the panel's own fields holds the keyboard: its
    /// [`Panel::focus`], or a field it shows in the header.
    /// Text from a paste or the input method while this pane is selected
    /// and no field of the panel's own has the keyboard. True when taken.
    fn text(&mut self, _: &str, _: &mut App) -> bool {
        false
    }
    fn holds_focus(&self, window: &Window, cx: &App) -> bool {
        self.focus(cx)
            .is_some_and(|focus| focus.contains_focused(window, cx))
    }
    #[cfg(any(test, feature = "visual-capture"))]
    fn as_any(&self) -> &dyn Any;
}

/// The open panels by pane, and the kinds that may open them.
pub(in crate::tmux_snapshot) struct Panels {
    kinds: Vec<&'static dyn PanelKind>,
    open: BTreeMap<String, Box<dyn Panel>>,
}

impl Default for Panels {
    fn default() -> Self {
        Self {
            kinds: KINDS.to_vec(),
            open: BTreeMap::new(),
        }
    }
}

impl Panels {
    /// A kind only a test knows, asked after the registered ones.
    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn register(&mut self, kind: &'static dyn PanelKind) {
        self.kinds.push(kind);
    }

    #[cfg(any(test, feature = "visual-capture"))]
    pub(in crate::tmux_snapshot) fn get(&self, pane: &str) -> Option<&dyn Panel> {
        self.open.get(pane).map(|panel| &**panel)
    }

    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn iter(&self) -> impl Iterator<Item = &dyn Panel> {
        self.open.values().map(|panel| &**panel)
    }

    fn claim(&self, pane: &str, state: &browser::State) -> Option<(&'static dyn PanelKind, Claim)> {
        self.kinds
            .iter()
            .find_map(|kind| kind.claim(pane, state).map(|claim| (*kind, claim)))
    }
}

/// What a panel paints over its pane's cells with (#925): the page's shade,
/// which every pane has (#1028).
pub(in crate::tmux_snapshot) fn card_fill(theme: &Theme) -> Hsla {
    rgb(theme.background).into()
}

#[cfg(test)]
thread_local! {
    /// The fill each panel's shell last painted, by pane, for the tests.
    pub(in crate::tmux_snapshot) static SHELL_FILLS: std::cell::RefCell<BTreeMap<String, Hsla>> =
        Default::default();
}

/// Where a panel paints: its pane's content area, and whether it reaches the
/// canvas's right or bottom edge instead of the grid's.
struct Place {
    rect: Bounds<Pixels>,
    right: bool,
    bottom: bool,
}

impl SnapshotView {
    /// The kind painted over `pane`, if any.
    pub(in crate::tmux_snapshot) fn painted_kind(
        &self,
        pane: &str,
    ) -> Option<&'static dyn PanelKind> {
        match self.panels.claim(pane, &self.browser_state)? {
            (kind, Claim::Painted) => Some(kind),
            (_, Claim::Kept) => None,
        }
    }

    /// Whether a panel paints over `pane`.
    pub(in crate::tmux_snapshot) fn is_panel_pane(&self, pane: &str) -> bool {
        self.painted_kind(pane).is_some()
    }

    /// Whether the selected pane is a panel's: then no key, paste or IME text
    /// may reach the program below it, whatever the panel's state.
    pub(in crate::tmux_snapshot) fn panel_owns_input(&self) -> bool {
        self.browser_state
            .selected_pane
            .as_deref()
            .is_some_and(|pane| self.is_panel_pane(pane))
    }

    /// Where the open panel on `pane` takes the keyboard, if it has a field.
    pub(in crate::tmux_snapshot) fn panel_focus(
        &self,
        pane: &str,
        cx: &App,
    ) -> Option<FocusHandle> {
        self.panels.open.get(pane)?.focus(cx)
    }

    /// The header icon of a painted panel.
    pub(in crate::tmux_snapshot) fn panel_icon(&self, pane: &str) -> Option<&'static str> {
        self.painted_kind(pane)
            .map(|kind| kind.icon(pane, &self.browser_state))
    }

    /// A painted panel's header.
    pub(in crate::tmux_snapshot) fn panel_header(
        &self,
        pane: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let kind = self.painted_kind(pane)?;
        let panel = self.panels.open.get(pane)?;
        if panel.kind() != kind.name() {
            return None;
        }
        let theme = self.theme();
        let host = Host {
            theme: &theme,
            focus: &self.terminal_focus,
        };
        panel.header(&host, cx)
    }

    /// Keys for the selected pane's panel, called before any terminal input,
    /// which the caller then skips. True when the key is swallowed: every key
    /// without ⌘, and ⌘V, is, unless the panel's own field has the focus.
    pub(in crate::tmux_snapshot) fn panel_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(pane) = self.browser_state.selected_pane.clone() else {
            return false;
        };
        if !self.is_panel_pane(&pane) {
            return false;
        }
        self.open_panel(&pane, cx);
        // Keys can arrive before the frame that mounts the body: it takes the
        // publication now, and draws it on the next frame.
        let theme = self.theme();
        if let Some(panel) = self.panels.open.get_mut(&pane)
            && panel.sync(&self.browser_state, &theme, cx)
        {
            App::notify(cx, panel.body().entity_id());
        }
        for (other, panel) in &mut self.panels.open {
            if *other != pane {
                panel.yield_input(cx);
            }
        }
        let host = Host {
            theme: &theme,
            focus: &self.terminal_focus,
        };
        let Some(panel) = self.panels.open.get_mut(&pane) else {
            return false;
        };
        // A panel with its own field (S5's composer) gets its keys there.
        // They still stop here, short of the terminal, but are not
        // swallowed: the field's text input and bindings need them.
        if panel
            .focus(cx)
            .is_some_and(|focus| focus.contains_focused(window, cx))
        {
            return false;
        }
        let used = panel.key(event, &host, window, cx);
        let m = event.keystroke.modifiers;
        let handled = used || !m.platform || event.keystroke.key == "v";
        if handled {
            cx.stop_propagation();
            window.prevent_default();
        }
        handled
    }

    /// Committed text for the selected pane's panel: true when the panel
    /// took it. It never reaches the program below either way.
    pub(in crate::tmux_snapshot) fn panel_text(
        &mut self,
        text: &str,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(pane) = self.browser_state.selected_pane.clone() else {
            return false;
        };
        if !self.is_panel_pane(&pane) {
            return false;
        }
        self.open_panel(&pane, cx);
        self.panels
            .open
            .get_mut(&pane)
            .is_some_and(|panel| panel.text(text, cx))
    }

    /// Opens the panel for `pane` if its kind claims it and it is not open
    /// as that kind already.
    pub(in crate::tmux_snapshot) fn open_panel(&mut self, pane: &str, cx: &mut Context<Self>) {
        let Some((kind, _)) = self.panels.claim(pane, &self.browser_state) else {
            return;
        };
        if self
            .panels
            .open
            .get(pane)
            .is_some_and(|panel| panel.kind() == kind.name())
        {
            return;
        }
        let panel = kind.open(pane, cx.entity().downgrade(), cx);
        self.panels.open.insert(pane.to_owned(), panel);
    }

    /// Whether something the user opened lies over the panes. The machine
    /// dialogs are modes of the picker. What's new is left out on purpose: its
    /// card is on Home, where no pane shows, and it stays due until someone
    /// closes it there. Counting it would stop every key from answering a
    /// request until then.
    fn panes_covered(&self) -> bool {
        self.picker.is_some()
            || self.pane_actions.is_some()
            || self.pane_close.is_some()
            || self.browser_address.is_some()
            || self.session_edit.is_some()
            || self.about.is_some()
    }

    /// Drops the panels no kind claims, and gives the others the latest
    /// publication. Returns the panes whose body must draw afresh.
    fn sync_panels(&mut self, window: &Window, cx: &mut Context<Self>) -> Vec<String> {
        // A panel that stops painting while its own field has the keyboard
        // takes that field away, and the window then gives the keyboard to
        // the terminal. Keys typed for the field would reach the pane's
        // program: input waits for a click instead (#865 review item 4).
        let dropped_focus = self
            .panels
            .open
            .iter()
            .any(|(pane, panel)| !self.is_panel_pane(pane) && panel.holds_focus(window, cx));
        if dropped_focus {
            self.interrupt_input(cx);
        }
        let state = &self.browser_state;
        let kinds = &self.panels;
        let gone: Vec<String> = self
            .panels
            .open
            .iter()
            .filter(|(pane, panel)| {
                kinds
                    .claim(pane, state)
                    .is_none_or(|(kind, _)| kind.name() != panel.kind())
            })
            .map(|(pane, _)| pane.clone())
            .collect();
        for pane in gone {
            self.panels.open.remove(&pane);
        }
        let (theme, outlines) = (self.theme(), self.outlines());
        let covered = self.panes_covered();
        let mut fresh = Vec::new();
        for (pane, panel) in &mut self.panels.open {
            if panel.outline(outlines, cx)
                | panel.cover(covered, cx)
                | panel.sync(&self.browser_state, &theme, cx)
            {
                fresh.push(pane.clone());
            }
        }
        fresh
    }

    /// The panels' bodies, each over its pane card's content area.
    pub(in crate::tmux_snapshot) fn panel_overlays(
        &mut self,
        width: f32,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(mut cards) = self.card_layout(width) else {
            self.sync_panels(window, cx);
            return Vec::new();
        };
        for region in &cards.regions {
            if self.is_panel_pane(&region.id) {
                self.open_panel(&region.id, cx);
            }
        }
        let fresh = self.sync_panels(window, cx);
        self.land_new_chat(window, cx);
        // A divider drag shows its preview before tmux answers; panels
        // follow it as the headers do.
        if let Some(preview) = self.divider_content_preview() {
            cards = cards.reflow(&preview.regions);
        }
        let right = cards.regions.iter().map(|r| r.left + r.width).max();
        let bottom = cards.regions.iter().map(|r| r.top + r.height).max();
        let mut out = Vec::new();
        for region in &cards.regions {
            if !self.is_panel_pane(&region.id) {
                continue;
            }
            // A card on the canvas's right or bottom edge is painted out to
            // that edge on every frame (`card_in`), before tmux answers a
            // resize with a new grid. The panel reaches the same edge, so
            // it reflows with the window, not when the grid catches up.
            let place = Place {
                rect: cards.content(region),
                right: right == Some(region.left + region.width),
                bottom: bottom == Some(region.top + region.height),
            };
            let afresh = fresh.contains(&region.id);
            if let Some(shell) = self.panel_shell(&region.id, place, afresh, cx) {
                out.push(shell);
            }
        }
        out
    }

    /// The opaque shell a body paints in, placed over its pane.
    fn panel_shell(
        &self,
        pane: &str,
        place: Place,
        afresh: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let panel = self.panels.open.get(pane)?;
        let rect = place.rect;
        let palette = super::design::palette(&self.theme());
        let id = pane.to_owned();
        let selector = format!("{}:{pane}", panel.kind());
        let body = panel
            .body()
            .cached_isolated(StyleRefinement::default().size_full())
            .fresh(afresh);
        let shell = div()
            .id(SharedString::from(selector.clone()))
            .debug_selector(move || selector.clone())
            .absolute()
            .left(rect.origin.x)
            .top(rect.origin.y)
            .map(|shell| match place.right {
                true => shell.right(px(super::pane_cards::PAD)),
                false => shell.w(rect.size.width),
            })
            .map(|shell| match place.bottom {
                true => shell.bottom(px(super::pane_cards::BOTTOM_PAD)),
                false => shell.h(rect.size.height),
            })
            .overflow_hidden()
            .occlude()
            .bg({
                let fill = card_fill(&self.theme());
                #[cfg(test)]
                SHELL_FILLS.with(|fills| fills.borrow_mut().insert(pane.to_owned(), fill));
                fill
            })
            .text_color(palette.text)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |view, _, window, cx| {
                    if view.browser_state.selected_pane.as_deref() != Some(id.as_str()) {
                        view.select(Selection::Pane(id.clone()), window, cx);
                    }
                    let focus = view
                        .panels
                        .open
                        .get(&id)
                        .and_then(|panel| panel.focus(cx))
                        .unwrap_or_else(|| view.terminal_focus.clone());
                    focus.focus(window, cx);
                }),
            )
            .on_scroll_wheel(|_, _, cx| cx.stop_propagation())
            .child(body);
        Some(shell.into_any_element())
    }
}

#[cfg(test)]
#[path = "pane_panel/tests.rs"]
mod tests;
