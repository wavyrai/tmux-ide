//! Whether the waiting request's card has been on screen long enough for a
//! key to answer it (#1112).
//!
//! A window draws a waiting frame just before it handles a key, so "the card
//! was drawn" is already true for a card nobody saw. A key answers only once
//! the start of the card has been in view, without a break, for [`READ`], and
//! while the card has stayed in view since.
use super::model::Asked;
use gpui::*;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    time::{Duration, Instant},
};

/// How long a card is in view before a key answers it.
pub(crate) const READ: Duration = Duration::from_millis(500);

/// The start of a card: its title and the command's first lines.
const START: f32 = 80.;

#[derive(Clone, Default)]
pub(crate) struct InView {
    /// The request whose card this frame has shown so far, and whether its
    /// start was in view.
    drawn: Rc<RefCell<Option<(Asked, bool)>>>,
    /// The request in view in the last frame.
    seen: Rc<RefCell<Option<Seen>>>,
    /// Something lies over the pane: a picker, a menu, a dialog.
    covered: Rc<Cell<bool>>,
}

struct Seen {
    key: Asked,
    /// Since when the start of the card is in view, if it is.
    start: Option<Instant>,
    /// The start was in view for [`READ`] before it scrolled away.
    read: bool,
}

impl Seen {
    fn read(&self, now: Instant) -> bool {
        self.read
            || self
                .start
                .is_some_and(|since| now.saturating_duration_since(since) >= READ)
    }
}

impl InView {
    /// Whether the card of the request `key` is in view and is being read, or
    /// was: if not, a key has to bring its start into view first.
    pub(crate) fn shows(&self, key: &Asked) -> bool {
        self.seen
            .borrow()
            .as_ref()
            .is_some_and(|seen| seen.key == *key && (seen.read || seen.start.is_some()))
    }

    /// Whether a key pressed `now` answers the request `key`.
    pub(crate) fn read(&self, key: &Asked, now: Instant) -> bool {
        self.seen
            .borrow()
            .as_ref()
            .is_some_and(|seen| seen.key == *key && seen.read(now))
    }

    /// Whether something lies over the pane. True when that changed.
    pub(crate) fn cover(&self, covered: bool) -> bool {
        self.covered.replace(covered) != covered
    }

    /// Lies under the card of the request `key` and says when it is in view:
    /// at least half of it, or of the space it has when it is taller.
    pub(crate) fn card(&self, key: Asked) -> impl IntoElement + use<> {
        let drawn = self.drawn.clone();
        over(move |bounds, window, _| {
            let room = window.content_mask().bounds;
            let shown = bounds.intersect(&room).size.height;
            if shown > px(0.) && shown * 2. >= bounds.size.height.min(room.size.height) {
                let start = bounds.top() >= room.top() - px(1.)
                    && shown >= px(START).min(bounds.size.height).min(room.size.height);
                *drawn.borrow_mut() = Some((key, start));
            }
        })
    }

    /// Comes after the transcript, once per frame: the frame is laid out, so
    /// whether it shows a card is known. `menu`: this frame draws the pane's
    /// own menu, which can lie over the card as well.
    pub(crate) fn frame(&self, menu: bool) -> impl IntoElement + use<> {
        let Self {
            drawn,
            seen,
            covered,
        } = self.clone();
        over(move |_, window, cx| {
            // Kept only from one frame to the next: a pane that was not on
            // screen for a while starts over.
            window.use_keyed_state("chat-permission-in-view", cx, |_, _| {
                seen.take();
            });
            let now = cx.background_executor().now();
            let before = seen.take();
            let drawn = drawn.take().filter(|_| !menu && !covered.get());
            *seen.borrow_mut() = drawn.map(|(key, start)| {
                let before = before.filter(|before| before.key == key);
                Seen {
                    key,
                    start: start.then(|| before.as_ref().and_then(|b| b.start).unwrap_or(now)),
                    read: before.is_some_and(|before| before.read(now)),
                }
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
