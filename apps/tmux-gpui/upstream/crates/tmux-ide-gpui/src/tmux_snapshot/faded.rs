//! A name too long for its room fades out at its end (#1028), over the
//! frosted sidebar too: the letters themselves lose their ink, since no
//! colour laid over them would match what is behind the window.
use super::cut;
use crate::lattice::size::NAME_FADE;
use gpui::{prelude::*, *};
use std::{cell::RefCell, rc::Rc};

/// Something that shows over a row's end under the pointer or the keyboard:
/// the names in the row fade out before it while it does. Only the paint
/// changes, so nothing moves.
#[derive(Clone)]
pub(super) struct Cover {
    /// Its room at the row's right end.
    pub width: Pixels,
    /// It shows whether or not the pointer is on the row.
    pub always: bool,
    /// The row as last laid out, by [`Self::track`].
    row: Rc<RefCell<Option<Hitbox>>>,
}

impl Cover {
    pub(super) fn new(width: Pixels, always: bool) -> Self {
        Self {
            width,
            always,
            row: Rc::default(),
        }
    }
    /// Goes in the row, before the names. The row draws again as the pointer
    /// comes and goes, since the cover itself shows by the row's hover group.
    pub(super) fn track(&self) -> impl IntoElement {
        let row = self.row.clone();
        canvas(
            move |bounds, window, _| {
                *row.borrow_mut() = Some(window.insert_hitbox(bounds, HitboxBehavior::Normal));
            },
            |_, (), _, _| {},
        )
        .absolute()
        .inset_0()
    }
    /// Where it starts when it shows, once the row is laid out.
    pub(super) fn start(&self) -> Option<Pixels> {
        let row = self.row.borrow();
        row.as_ref().map(|row| row.bounds.right() - self.width)
    }
    /// Where it starts, while it shows.
    fn left(&self, window: &Window) -> Option<Pixels> {
        let shows =
            self.always || (self.row.borrow().as_ref()).is_some_and(|row| row.is_hovered(window));
        self.start().filter(|_| shows)
    }
}

/// `child`, which holds `name` on one line; its end fades where the name is
/// wider than it, or runs on under `cover`.
pub(super) fn faded(name: SharedString, cover: Option<Cover>, child: impl IntoElement) -> Faded {
    Faded {
        name,
        cover,
        child: child.into_any_element(),
    }
}

pub(super) struct Faded {
    name: SharedString,
    cover: Option<Cover>,
    child: AnyElement,
}

impl IntoElement for Faded {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}

impl Element for Faded {
    type RequestLayoutState = ();
    /// The name's width.
    type PrepaintState = Pixels;

    fn id(&self) -> Option<ElementId> {
        None
    }
    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }
    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        (self.child.request_layout(window, cx), ())
    }
    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Pixels {
        self.child.prepaint(window, cx);
        cut::width(&self.name, &window.text_style(), window)
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        name: &mut Pixels,
        window: &mut Window,
        cx: &mut App,
    ) {
        // Up to its own box, or to the cover where that comes first.
        let mut region = bounds;
        if let Some(left) = self.cover.as_ref().and_then(|cover| cover.left(window)) {
            region.size.width = region.size.width.min(left - region.left());
        }
        let fades = *name > region.size.width.ceil();
        #[cfg(test)]
        FADED.with(|faded| {
            let mut faded = faded.borrow_mut();
            faded.retain(|(name, _)| *name != self.name);
            faded.push((self.name.clone(), fades.then(|| region.right())));
        });
        let fade = fades.then_some(EdgeFade {
            bounds: region,
            band: px(NAME_FADE),
            top: false,
            bottom: false,
            left: false,
            right: true,
        });
        window.with_edge_fade(fade, |window| self.child.paint(window, cx));
    }
}

#[cfg(test)]
thread_local! {
    static FADED: RefCell<Vec<(SharedString, Option<Pixels>)>> = Default::default();
}
/// Whether `name` faded when it was last painted on this thread; `None`
/// where it never was.
#[cfg(test)]
pub(super) fn last(name: &str) -> Option<bool> {
    last_end(name).map(|end| end.is_some())
}
/// Where `name` had faded out when it was last painted; `Some(None)` where it
/// showed whole.
#[cfg(test)]
pub(super) fn last_end(name: &str) -> Option<Option<Pixels>> {
    FADED.with(|faded| {
        let faded = faded.borrow();
        faded.iter().find(|(n, _)| n == name).map(|(_, end)| *end)
    })
}
