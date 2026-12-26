//! A name too long for its room fades out at its end (#1028), over the
//! frosted sidebar too: the letters themselves lose their ink, since no
//! colour laid over them would match what is behind the window.
use super::cut;
use crate::lattice::size::NAME_FADE;
use gpui::{prelude::*, *};

/// `child`, which holds `name` on one line; its end fades where the name is
/// wider than it.
pub(super) fn faded(name: SharedString, child: impl IntoElement) -> Faded {
    Faded {
        name,
        child: child.into_any_element(),
    }
}

pub(super) struct Faded {
    name: SharedString,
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
    /// Whether the name is too long.
    type PrepaintState = bool;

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
        bounds: Bounds<Pixels>,
        (): &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> bool {
        self.child.prepaint(window, cx);
        cut::width(&self.name, &window.text_style(), window) > bounds.size.width.ceil()
    }
    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        (): &mut (),
        fades: &mut bool,
        window: &mut Window,
        cx: &mut App,
    ) {
        #[cfg(test)]
        FADED.with(|faded| {
            let mut faded = faded.borrow_mut();
            faded.retain(|(name, _)| *name != self.name);
            faded.push((self.name.clone(), *fades));
        });
        let fade = fades.then_some(EdgeFade {
            bounds,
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
    static FADED: std::cell::RefCell<Vec<(SharedString, bool)>> = Default::default();
}
/// Whether `name` faded when it was last painted on this thread; `None`
/// where it never was.
#[cfg(test)]
pub(super) fn last(name: &str) -> Option<bool> {
    FADED.with(|faded| {
        let faded = faded.borrow();
        faded
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, fades)| *fades)
    })
}
