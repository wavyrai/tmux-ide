//! The reader's keys: find, copy and scrolling. The host calls them before
//! any terminal input and swallows every key without ⌘, and ⌘V, whatever
//! they return (`pane_panel.rs`).
use super::view::ReaderPane;
use bezel_markdown::render::selectable;
use gpui::{prelude::*, *};

/// One arrow-key step.
const LINE: f32 = 40.;

impl ReaderPane {
    /// True when the key was used or swallowed.
    pub(super) fn key(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.find.is_some() && self.doc().is_none() {
            self.set_find(None);
        }
        if let Some(find) = &self.find
            && find.generation != self.published.as_ref().map_or(0, |r| r.generation)
        {
            self.refresh_find(false, cx);
        }
        let doc = self.doc();
        let keystroke = &event.keystroke;
        let m = keystroke.modifiers;
        let key = keystroke.key.as_str();
        let scroll = self.scroll.clone();
        let page = f32::from(scroll.bounds().size.height) * 0.9;
        let by = |delta: f32| {
            let offset = scroll.offset();
            let max = scroll.max_offset().y;
            let y = (f32::from(offset.y) - delta).clamp(-f32::from(max), 0.);
            scroll.set_offset(point(offset.x, px(y)));
        };
        let shown = doc.is_some();
        let handled = match (key, m.platform, m.control || m.alt) {
            ("f", true, false) if !m.shift && shown => {
                self.open_find(window, cx);
                true
            }
            ("c", true, false) if !m.shift => {
                if let (Some(doc), Some(selection)) =
                    (&doc, self.selection.filter(|s| !s.is_collapsed()))
                {
                    cx.write_to_clipboard(ClipboardItem::new_string(selectable::copied(
                        doc, selection,
                    )));
                }
                true
            }
            // Paste goes nowhere: a reader takes no text.
            ("v", true, _) => true,
            ("up" | "home", true, false) | ("home", false, false) if shown => {
                by(f32::MIN / 4.);
                true
            }
            ("down" | "end", true, false) | ("end", false, false) if shown => {
                by(f32::MAX / 4.);
                true
            }
            ("up", false, false) if shown => {
                by(-LINE);
                true
            }
            ("down", false, false) if shown => {
                by(LINE);
                true
            }
            ("pageup", false, false) if shown => {
                by(-page);
                true
            }
            ("pagedown", false, false) if shown => {
                by(page);
                true
            }
            ("space", false, false) if shown => {
                by(if m.shift { -page } else { page });
                true
            }
            ("escape", false, false) => {
                self.selection = None;
                true
            }
            // Everything else without ⌘, Control and Option included: swallowed,
            // so typing never reaches `tmux-ide show` (Control-C would end it).
            (_, false, _) => true,
            // Other ⌘ shortcuts are the app's, never the terminal's.
            _ => false,
        };
        if handled {
            cx.notify();
        }
        handled
    }
}
