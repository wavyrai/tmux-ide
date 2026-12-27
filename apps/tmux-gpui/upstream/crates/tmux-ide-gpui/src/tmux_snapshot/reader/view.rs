//! The reader as a pane panel (#865): its kind, and its body as its own
//! entity. Selection, scroll, find and the reload notice belong to the body;
//! the document belongs to the worker's publication. The header is in
//! `header.rs` and the keys in `keys.rs`.
use super::{Published, Status, find};
use crate::{
    config::Theme,
    search_input::SearchInput,
    tmux_snapshot::{
        SnapshotView, browser,
        pane_panel::{Claim, Host, Panel, PanelKind},
    },
};
use bezel_markdown::{
    Annotation, BlockLayouts, Cursor, Editing, Part, RevealMode, Selection,
    render::selectable::{self, Pointer},
};
use gpui::{prelude::*, *};
#[cfg(any(test, feature = "visual-capture"))]
use std::any::Any;
use std::{
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

/// Side padding of the text column, and its widest measure.
const SIDE: f32 = crate::lattice::MARGIN;
const COLUMN: f32 = 720.;
/// How long "Updated just now" stays after a reload.
pub(super) const UPDATED_FOR: Duration = Duration::from_secs(3);

/// The reader kind: a pane the daemon marks with a Markdown file.
pub(in crate::tmux_snapshot) struct Kind;

impl PanelKind for Kind {
    fn name(&self) -> &'static str {
        "reader"
    }

    /// A reader paints over its pane unless its reads failed, where the
    /// pane's terminal (`tmux-ide show`) is the better view.
    fn claim(&self, pane: &str, state: &browser::State) -> Option<Claim> {
        let published = state.readers.get(pane)?;
        Some(match published.status {
            Status::Unavailable => Claim::Kept,
            _ => Claim::Painted,
        })
    }

    fn icon(&self, _: &str, _: &browser::State) -> &'static str {
        "icons/note.svg"
    }

    fn open(&self, pane: &str, _: WeakEntity<SnapshotView>, cx: &mut App) -> Box<dyn Panel> {
        if !cx.has_global::<LinksInstalled>() {
            bezel_markdown::AppExt::set_links::<super::ReaderLinks>(cx);
            cx.set_global(LinksInstalled);
        }
        let pane = pane.to_owned();
        #[cfg(test)]
        let find_open = Rc::new(std::cell::Cell::new(false));
        Box::new(ReaderPanel {
            #[cfg(test)]
            find_open: find_open.clone(),
            body: cx.new(|_| ReaderPane {
                pane,
                published: None,
                theme: None,
                scroll: ScrollHandle::default(),
                layouts: BlockLayouts::default(),
                selection: None,
                dragging: false,
                generation: 0,
                updated_at: None,
                find: None,
                #[cfg(test)]
                find_open,
                renders: 0,
            }),
        })
    }
}

struct LinksInstalled;
impl Global for LinksInstalled {}

pub(super) struct Find {
    pub input: Entity<SearchInput>,
    pub matches: Vec<Selection>,
    pub current: Option<usize>,
    pub generation: u64,
    pub _changed: Subscription,
}

/// One reader pane's body.
pub(in crate::tmux_snapshot) struct ReaderPane {
    pub(super) pane: String,
    pub(in crate::tmux_snapshot) published: Option<Arc<Published>>,
    pub(in crate::tmux_snapshot) theme: Option<Theme>,
    pub(in crate::tmux_snapshot) scroll: ScrollHandle,
    pub(super) layouts: BlockLayouts,
    pub(in crate::tmux_snapshot) selection: Option<Selection>,
    dragging: bool,
    pub(super) generation: u64,
    pub(in crate::tmux_snapshot) updated_at: Option<Instant>,
    pub(super) find: Option<Find>,
    /// Whether `find` is open, readable without the app.
    #[cfg(test)]
    find_open: Rc<std::cell::Cell<bool>>,
    /// How many times the body rendered: the render-count tests read it.
    pub(in crate::tmux_snapshot) renders: usize,
}

/// The open reader over one pane.
pub(in crate::tmux_snapshot) struct ReaderPanel {
    pub(in crate::tmux_snapshot) body: Entity<ReaderPane>,
    #[cfg(test)]
    find_open: Rc<std::cell::Cell<bool>>,
}

impl Panel for ReaderPanel {
    fn kind(&self) -> &'static str {
        "reader"
    }

    fn sync(&mut self, state: &browser::State, theme: &Theme, cx: &mut App) -> bool {
        self.body.update(cx, |body, cx| {
            let published = state.readers.get(&body.pane).cloned();
            let same = match (&body.published, &published) {
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                (None, None) => true,
                _ => false,
            };
            if same && body.theme.as_ref() == Some(theme) {
                return false;
            }
            body.theme = Some(theme.clone());
            if let Some(published) = &published
                && body.generation != published.generation
            {
                // A later read is a reload: say so in the header for a moment.
                if body.generation != 0 {
                    body.updated_at = Some(Instant::now());
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(UPDATED_FOR).await;
                        let _ = this.update(cx, |_, cx| cx.notify());
                    })
                    .detach();
                }
                body.generation = published.generation;
                body.selection = None;
            }
            body.published = published;
            true
        })
    }

    fn body(&self) -> AnyView {
        self.body.clone().into()
    }

    fn header(&self, host: &Host, cx: &mut App) -> Option<AnyElement> {
        super::header::header(&self.body, host, cx)
    }

    fn key(&mut self, event: &KeyDownEvent, _: &Host, window: &mut Window, cx: &mut App) -> bool {
        self.body.update(cx, |body, cx| body.key(event, window, cx))
    }

    fn holds_focus(&self, window: &Window, cx: &App) -> bool {
        self.body
            .read(cx)
            .find
            .as_ref()
            .is_some_and(|find| find.input.read(cx).focus.contains_focused(window, cx))
    }

    fn yield_input(&mut self, cx: &mut App) {
        self.body.update(cx, |body, cx| {
            if body.find.is_some() {
                body.set_find(None);
                cx.notify();
            }
        });
    }

    #[cfg(any(test, feature = "visual-capture"))]
    fn as_any(&self) -> &dyn Any {
        self
    }
}

impl ReaderPane {
    pub(super) fn set_find(&mut self, find: Option<Find>) {
        #[cfg(test)]
        self.find_open.set(find.is_some());
        self.find = find;
    }

    /// The document, while the reader paints over its pane.
    pub(super) fn doc(&self) -> Option<Arc<bezel_markdown::Doc>> {
        self.published
            .as_ref()
            .filter(|r| r.status != Status::Unavailable)?
            .doc
            .clone()
    }
}

impl Render for ReaderPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.renders += 1;
        let root = div().size_full();
        let (Some(published), Some(theme)) = (self.published.clone(), self.theme.as_ref()) else {
            return root.into_any_element();
        };
        let palette = crate::tmux_snapshot::design::palette(theme);
        let notice = |text: String| {
            div()
                .p(px(SIDE))
                .text_color(palette.text_muted)
                .child(text)
                .into_any_element()
        };
        let Some(doc) = published.doc.clone() else {
            let text = match &published.status {
                Status::TooLarge(size) => format!(
                    "{} is too large to show here ({:.1} MiB; the limit is 4 MiB). Run tmux-ide show {} in a terminal to read it.",
                    published.name,
                    *size as f64 / (1024. * 1024.),
                    published.name
                ),
                Status::Missing => format!("{} was removed or renamed.", published.name),
                _ => format!("Opening {}…", published.name),
            };
            return root.child(notice(text)).into_any_element();
        };
        let pane = self.pane.clone();
        let missing = published.status == Status::Missing;
        let annotations: Vec<(Selection, Annotation)> = self
            .find
            .as_ref()
            .map(|f| {
                f.matches
                    .iter()
                    .enumerate()
                    .map(|(at, s)| {
                        let kind = if Some(at) == f.current {
                            Annotation::Current
                        } else {
                            Annotation::Match
                        };
                        (*s, kind)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let jump_layouts = self.layouts.clone();
        let jump: bezel_markdown::OnJump = Rc::new(move |block, window, _| {
            jump_layouts.reveal_with(
                Selection::at(Cursor::new(block, Part::Body, 0)),
                RevealMode::Nearest,
            );
            window.refresh();
        });
        let body = selectable::render_with(
            SharedString::from(format!("reader-text:{pane}")),
            &doc,
            &self.layouts,
            self.selection,
            self.dragging,
            Editing {
                annotations: &annotations,
                scroll: Some(&self.scroll),
                jump: Some(jump),
                ..Editing::default()
            },
            window,
            cx,
            move |body: &mut ReaderPane, pointer, cx| {
                match pointer {
                    Pointer::Down(at, unit) => {
                        let range = if unit == bezel_ui::input::Granularity::Char {
                            at..at
                        } else {
                            match body.published.as_ref().and_then(|r| r.doc.as_ref()) {
                                Some(doc) => at.span(unit, doc),
                                None => at..at,
                            }
                        };
                        body.selection = Some(Selection::new(range.start, range.end));
                        body.dragging = true;
                    }
                    Pointer::Move(at) => {
                        if let Some(selection) = body.selection {
                            body.selection = Some(selection.extend_to(at));
                        }
                    }
                    Pointer::Up => body.dragging = false,
                }
                cx.notify();
            },
        );
        let mut column = div().w_full().max_w(px(COLUMN)).py(px(SIDE));
        if missing {
            column = column.child(
                div()
                    .pb(px(crate::lattice::INSET))
                    .text_color(palette.text_muted)
                    .child(format!("{} was removed or renamed.", published.name)),
            );
        }
        if published.lossy {
            column = column.child(
                div()
                    .pb(px(crate::lattice::INSET))
                    .text_color(palette.text_muted)
                    .child("Some bytes in this file are not UTF-8 and show as \u{fffd}."),
            );
        }
        column = column.child(div().when(missing, |d| d.opacity(0.5)).child(body));
        root.child(
            div()
                .id(SharedString::from(format!("reader-scroll:{pane}")))
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .child(
                    div()
                        .w_full()
                        .flex()
                        .justify_center()
                        .px(px(SIDE))
                        .child(column),
                ),
        )
        .into_any_element()
    }
}

impl ReaderPane {
    pub(super) fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(find) = &self.find {
            find.input.read(cx).focus.clone().focus(window, cx);
            return;
        }
        let theme = self.theme.clone().unwrap_or_default();
        let input = cx.new(|cx| {
            let mut input = SearchInput::new(cx).with_max_bytes(256);
            input.set_placeholder("Find", cx);
            input.set_appearance(crate::config::Config::default().ui, theme, cx);
            input
        });
        let changed = cx.subscribe(&input, |body: &mut Self, _, _, cx| {
            body.refresh_find(true, cx);
        });
        input.read(cx).focus.clone().focus(window, cx);
        self.set_find(Some(Find {
            input,
            matches: Vec::new(),
            current: None,
            generation: 0,
            _changed: changed,
        }));
        cx.notify();
    }

    pub(super) fn close_find(
        &mut self,
        focus: &FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.set_find(None);
        focus.focus(window, cx);
        cx.notify();
    }

    /// Matches again after the query or the document changed. A new query
    /// starts at its first match and shows it.
    pub(super) fn refresh_find(&mut self, query_changed: bool, cx: &mut Context<Self>) {
        let Some(doc) = self.doc() else {
            return;
        };
        let generation = self.published.as_ref().map_or(0, |r| r.generation);
        let Some(find) = &mut self.find else {
            return;
        };
        let query = find.input.read(cx).text().to_owned();
        let matches = find::matches(&doc, &query);
        find.current = if query_changed {
            find::step(None, matches.len(), true)
        } else {
            find.current.filter(|at| *at < matches.len())
        };
        find.matches = matches;
        find.generation = generation;
        if let Some(range) = find.current.map(|at| find.matches[at]) {
            self.layouts.reveal(range);
        }
        cx.notify();
    }

    pub(super) fn find_step(&mut self, forward: bool, cx: &mut Context<Self>) {
        let Some(find) = &mut self.find else {
            return;
        };
        find.current = find::step(find.current, find.matches.len(), forward);
        if let Some(range) = find.current.map(|at| find.matches[at]) {
            self.layouts.reveal(range);
        }
        cx.notify();
    }
}

impl SnapshotView {
    /// The reader body over `pane`, if one is open.
    #[cfg(any(test, feature = "visual-capture"))]
    pub(in crate::tmux_snapshot) fn reader_body(&self, pane: &str) -> Option<Entity<ReaderPane>> {
        let panel = self
            .panels
            .get(pane)?
            .as_any()
            .downcast_ref::<ReaderPanel>()?;
        Some(panel.body.clone())
    }

    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn reader_find_open(&self) -> bool {
        self.panels.iter().any(|panel| {
            panel
                .as_any()
                .downcast_ref::<ReaderPanel>()
                .is_some_and(|reader| reader.find_open.get())
        })
    }

    /// Whether the selected pane is a reader painted over its terminal: then
    /// no key, paste or IME text may reach the `tmux-ide show` process below,
    /// whatever the reader's state (loading, too large, removed or shown).
    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn reader_owns_input(&self) -> bool {
        self.browser_state
            .selected_pane
            .as_deref()
            .and_then(|pane| self.painted_kind(pane))
            .is_some_and(|kind| kind.name() == "reader")
    }

    /// Keys for the selected reader pane, as the window sends them.
    #[cfg(test)]
    pub(in crate::tmux_snapshot) fn reader_key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.panel_key(event, window, cx)
    }

    /// Dev-only: find open with a query typed, for `+reader` captures.
    #[cfg(feature = "visual-capture")]
    pub(in crate::tmux_snapshot) fn capture_reader_find(
        &mut self,
        pane: &str,
        query: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_panel(pane, cx);
        let Some(body) = self.reader_body(pane) else {
            return;
        };
        let published = self.browser_state.readers.get(pane).cloned();
        let theme = self.theme();
        body.update(cx, |body, cx| {
            body.theme = Some(theme);
            body.published = published;
            body.open_find(window, cx);
            if let Some(find) = &body.find {
                find.input
                    .update(cx, |input, cx| input.set_text_selected(query, cx));
            }
            body.refresh_find(true, cx);
            // The reload notice, as in the mockup.
            body.generation = body.published.as_ref().map_or(0, |r| r.generation);
            body.updated_at = Some(Instant::now());
        });
    }
}
