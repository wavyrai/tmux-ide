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
    /// The room the sidebar's list leaves over the footer: the card's
    /// height, or what [`Self::held`] keeps of it.
    room: Cell<Pixels>,
    /// The room the list was last laid out with, which its scroll handle's
    /// numbers go with.
    laid: Cell<Pixels>,
    /// The text ends in an ellipsis.
    clipped: Cell<bool>,
}

impl Measured {
    pub(super) fn room(&self) -> Pixels {
        self.room.get()
    }

    /// The room, as the list is laid out with it now.
    pub(super) fn lay_out(&self) -> Pixels {
        self.laid.set(self.room.get());
        self.laid.get()
    }

    /// The part of the room the list is scrolled into. Taking it back would
    /// pull the rows down, under a press if there is one, so it goes only as
    /// the list is scrolled back.
    fn held(&self, list: &ScrollHandle) -> Pixels {
        let scrolled = -list.offset().y;
        if scrolled <= px(0.) {
            return px(0.);
        }
        let laid = self.laid.get();
        (scrolled + laid - list.max_offset().y).clamp(px(0.), laid)
    }

    /// No card this frame: the list takes its room back, but for the part it
    /// is scrolled into.
    pub(super) fn no_card(&self, list: &ScrollHandle) {
        self.room.set(self.held(list));
    }

    #[cfg(test)]
    pub(super) fn set_room(&self, room: Pixels) {
        self.room.set(room);
    }

    /// A child of the box round the card: it measures the card, border and all.
    pub(super) fn probe(self: Rc<Self>, list: ScrollHandle, owner: EntityId) -> impl IntoElement {
        canvas(
            move |bounds, window, _| {
                let room = bounds.size.height.max(self.held(&list));
                if self.room.replace(room) != room {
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
            .when_some(self.said_of_session(), |text, said| {
                text.role(Role::Alert).aria_label(said)
            })
            .debug_selector(|| "tmux-status-viewport".into())
            .flex_1()
            .min_w_0()
            .px(px(crate::lattice::GAP))
            .py(px(crate::lattice::TIGHT))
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
