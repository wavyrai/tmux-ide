//! Whether the waiting request's card has been on screen long enough for a
//! key to answer it (#1112).
//!
//! A window draws a waiting frame just before it handles a key, so "the card
//! was drawn" is already true for a card nobody saw. A key answers only once
//! the card has been in view, without a break, for [`READ`].
use super::model::Asked;
use gpui::*;
use std::{
    cell::RefCell,
    rc::Rc,
    time::{Duration, Instant},
};

/// How long a card is in view before a key answers it.
pub(crate) const READ: Duration = Duration::from_millis(500);

#[derive(Clone, Default)]
pub(crate) struct InView {
    /// The request whose card this frame has shown so far.
    drawn: Rc<RefCell<Option<Asked>>>,
    /// The request in view in the last frame, and since when.
    since: Rc<RefCell<Option<(Asked, Instant)>>>,
}

impl InView {
    /// Whether the card of the request `key` is in view.
    pub(crate) fn shows(&self, key: &Asked) -> bool {
        self.since
            .borrow()
            .as_ref()
            .is_some_and(|(shown, _)| shown == key)
    }

    /// Whether a key pressed `now` answers the request `key`.
    pub(crate) fn read(&self, key: &Asked, now: Instant) -> bool {
        self.since.borrow().as_ref().is_some_and(|(shown, since)| {
            shown == key && now.saturating_duration_since(*since) >= READ
        })
    }

    /// Lies under the card of the request `key` and says when it is in view:
    /// at least half of it, or of the space it has when it is taller.
    pub(crate) fn card(&self, key: Asked) -> impl IntoElement + use<> {
        let drawn = self.drawn.clone();
        over(move |bounds, window, _| {
            let room = window.content_mask().bounds;
            let shown = bounds.intersect(&room).size.height;
            if shown > px(0.) && shown * 2. >= bounds.size.height.min(room.size.height) {
                *drawn.borrow_mut() = Some(key);
            }
        })
    }

    /// Comes after the transcript, once per frame: the frame is laid out, so
    /// whether it shows a card is known.
    pub(crate) fn frame(&self) -> impl IntoElement + use<> {
        let Self { drawn, since } = self.clone();
        over(move |_, window, cx| {
            // Kept only from one frame to the next: a pane that was not on
            // screen for a while starts over.
            window.use_keyed_state("chat-permission-in-view", cx, |_, _| {
                since.take();
            });
            let before = since.take();
            *since.borrow_mut() = drawn.take().map(|key| match before {
                Some((shown, at)) if shown == key => (key, at),
                _ => (key, cx.background_executor().now()),
            });
        })
    }
}

fn over(
    prepaint: impl FnOnce(Bounds<Pixels>, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    canvas(prepaint, |_, _, _, _| {})
        .absolute()
        .top_0()
        .left_0()
        .size_full()
}
