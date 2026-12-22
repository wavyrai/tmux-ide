//! How a status notice is laid out (#1024). On the sidebar's card it shows
//! every line, up to [`LINES`]; in the title strip, which is one row high, it
//! shows one. A longer text ends in an ellipsis and its tooltip says it all.
//! The sidebar's list ends above the card, so every row can be scrolled clear
//! of it.
use super::SnapshotView;
use gpui::{prelude::*, *};
use std::{cell::Cell, rc::Rc};

/// The most lines the sidebar's card shows. At the smallest window that
/// leaves the list more than a third of its height.
const LINES: usize = 8;

/// The notice as last laid out. A change is drawn on the next frame.
#[derive(Default)]
pub(super) struct Measured {
    /// The height of the sidebar's card; zero without one.
    height: Cell<Pixels>,
    /// The text ends in an ellipsis.
    clipped: Cell<bool>,
}

impl Measured {
    pub(super) fn height(&self) -> Pixels {
        self.height.get()
    }

    /// No card this frame: the list takes its room back at once.
    pub(super) fn no_card(&self) {
        self.height.set(px(0.));
    }

    #[cfg(test)]
    pub(super) fn set_height(&self, height: Pixels) {
        self.height.set(height);
    }

    /// A child of the card that measures it.
    pub(super) fn probe(self: Rc<Self>, owner: EntityId) -> impl IntoElement {
        canvas(
            move |bounds, window, _| {
                if self.height.replace(bounds.size.height) != bounds.size.height {
                    window.on_next_frame(move |_, cx| cx.notify(owner));
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
    }
}

impl SnapshotView {
    /// The notice's text, on the sidebar's card or in the title strip.
    pub(super) fn status_notice_text(
        &self,
        status: String,
        strip: bool,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let owner = cx.entity_id();
        let status = SharedString::from(status);
        let measured = self.sidebar_view.notice.clone();
        let clipped = measured.clipped.get();
        let text = StyledText::new(status.clone());
        let (layout, full) = (text.layout().clone(), status.clone());
        div()
            .id("connection-status")
            .debug_selector(|| "tmux-status-viewport".into())
            .flex_1()
            .min_w_0()
            .px_2()
            .py_1()
            .children(super::design::ink_probe(|| "status-text".into()))
            .child(
                div()
                    .debug_selector(|| "tmux-status-text".into())
                    .w_full()
                    .map(|line| match strip {
                        true => line.truncate(),
                        false => line.line_clamp(LINES).text_ellipsis(),
                    })
                    .on_children_prepainted(move |_, window, _| {
                        let now = layout.text() != full.as_ref();
                        if measured.clipped.replace(now) != now {
                            window.on_next_frame(move |_, cx| cx.notify(owner));
                        }
                    })
                    .child(text),
            )
            .when(clipped, |text| {
                text.tooltip(move |_, cx| super::glass_ink::wrapped_tooltip(status.clone(), cx))
            })
    }
}
