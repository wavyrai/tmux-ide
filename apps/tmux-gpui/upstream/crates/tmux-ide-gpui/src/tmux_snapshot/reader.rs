//! The Markdown reader pane (#756). `tmux-ide open notes.md` splits a tmux pane
//! running `tmux-ide show`, and the daemon marks it with the file's name. The
//! app paints the file over that pane's card with bezel-markdown, read-only.
//! It is a pane panel (`pane_panel.rs`): its kind and body are in `view.rs`.
//!
//! - The app never opens the path: the daemon reads the file and the images it
//!   allows (the file's folder or its git repository) through the reader
//!   routes, locally and over SSH alike (`browser_native_local_reader.rs`).
//! - Remote images are never fetched and raw HTML stays text ([`policy`]).
//! - Links open the system browser for http and https only ([`ReaderLinks`]).
use crate::typography::{self, Typeset as _};
use bezel_markdown::Doc;
use std::sync::Arc;

#[path = "reader/find.rs"]
pub(super) mod find;
#[path = "reader/header.rs"]
mod header;
#[path = "reader/keys.rs"]
mod keys;
#[path = "reader/policy.rs"]
pub(super) mod policy;
#[path = "reader/view.rs"]
pub(super) mod view;
#[path = "reader/work.rs"]
pub(super) mod work;
pub(super) use view::Kind;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) enum Status {
    #[default]
    Loading,
    Ready,
    /// Removed or renamed; the last content stays, dimmed.
    Missing,
    TooLarge(u64),
    /// Reads keep failing (any error, a 404 included: a daemon without the
    /// route never sends the reader badge, so a 404 is a pane that went away);
    /// the pane shows its terminal again.
    Unavailable,
}

/// One reader pane as the worker publishes it.
#[derive(Clone, Debug, Default)]
pub(super) struct Published {
    pub name: String,
    /// The parent folder's name, shown dimmed after the file name.
    pub folder: String,
    pub status: Status,
    /// The document as painted: images point at the app's cache or are text.
    pub doc: Option<Arc<Doc>>,
    /// Some bytes were not UTF-8 and show as U+FFFD.
    pub lossy: bool,
    /// Counts the contents read; a new value is a reload.
    pub generation: u64,
}

/// What a click on a link in a reader does. Nothing else in the app paints
/// bezel-markdown, so this is the app's one link policy for it.
pub(super) struct ReaderLinks;

impl bezel_markdown::Links for ReaderLinks {
    fn open(link: bezel_markdown::Link<'_>, _: &mut gpui::Window, cx: &mut gpui::App) {
        if let policy::LinkAction::Web(url) = policy::link_action(link.url) {
            cx.open_url(&url);
        }
    }

    fn hover(
        link: bezel_markdown::Link<'_>,
        _: &mut gpui::Window,
        cx: &mut gpui::App,
    ) -> Option<gpui::AnyElement> {
        use gpui::{prelude::*, px};
        let text: gpui::SharedString = match policy::link_action(link.url) {
            policy::LinkAction::Jump => return None,
            policy::LinkAction::Web(url) => url.chars().take(200).collect::<String>().into(),
            policy::LinkAction::Refused => "Link not opened".into(),
        };
        let theme = bezel_theme::Theme::of(cx);
        Some(
            gpui::div()
                .px(px(crate::lattice::GAP))
                .py(px(crate::lattice::TIGHT))
                .rounded_md()
                .bg(theme.surface_overlay)
                .border_1()
                .border_color(theme.border)
                .text_color(theme.text)
                .typeset(typography::SMALL)
                .child(text)
                .into_any_element(),
        )
    }
}

#[cfg(test)]
#[path = "reader/links_tests.rs"]
mod links_tests;
