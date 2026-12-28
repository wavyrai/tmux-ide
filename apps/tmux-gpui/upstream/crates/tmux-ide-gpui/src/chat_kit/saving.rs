//! The line that says a chat's history isn't being saved, and why. It stands
//! under the header while that is so; nothing in it can be pressed.
use super::style::Look;
use crate::typography::{self, Typeset as _};
use gpui::{accesskit::Live, prelude::*, *};

pub(crate) const WHAT: &str = "This chat's history isn't being saved";

pub(crate) fn line(reason: String, folder: Option<&str>, theme: &Look) -> impl IntoElement {
    let spoken = format!("{WHAT}. {reason}");
    let words = div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_wrap()
        .gap_x(px(crate::lattice::GAP))
        .child(
            div()
                .text_color(theme.text)
                .weight(typography::MEDIUM)
                .child(WHAT),
        )
        .child(
            div()
                .debug_selector(|| "chat-unsaved-reason".into())
                .max_w_full()
                .child(reason),
        )
        .children(folder.map(|folder| {
            div()
                .debug_selector(|| "chat-unsaved-folder".into())
                .max_w_full()
                .truncate()
                .child(folder.to_owned())
        }));
    let line = theme
        .outlined(div())
        .debug_selector(|| "chat-unsaved".into())
        .flex_none()
        .mx(px(crate::lattice::BLOCK))
        .mt(px(crate::lattice::GAP))
        .px(px(crate::lattice::INSET))
        .py(px(crate::lattice::GAP))
        .flex()
        .gap(px(crate::lattice::GAP))
        .rounded(px(crate::lattice::size::ROW_RADIUS))
        .bg(theme.surface_raised)
        .typeset(typography::SMALL)
        .text_color(theme.text_muted)
        .child(
            // As high as the first line of words, so the dot sits beside it.
            div()
                .h(px(typography::SMALL.line()))
                .flex()
                .flex_none()
                .items_center()
                .child(div().size(px(5.)).rounded_full().bg(theme.warning)),
        )
        .child(words);
    Spoken {
        line: line.id("chat-unsaved"),
        words: spoken.into(),
    }
}

/// Has VoiceOver read `words` once, when the line appears or they change:
/// GPUI has no builder for a live region.
struct Spoken {
    line: Stateful<Div>,
    words: SharedString,
}

impl IntoElement for Spoken {
    type Element = Self;
    fn into_element(self) -> Self {
        self
    }
}

impl Element for Spoken {
    type RequestLayoutState = <Stateful<Div> as Element>::RequestLayoutState;
    type PrepaintState = <Stateful<Div> as Element>::PrepaintState;

    fn id(&self) -> Option<ElementId> {
        Element::id(&self.line)
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        self.line.source_location()
    }

    fn request_layout(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        self.line.request_layout(id, inspector, window, cx)
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        self.line
            .prepaint(id, inspector, bounds, layout, window, cx)
    }

    fn paint(
        &mut self,
        id: Option<&GlobalElementId>,
        inspector: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.line
            .paint(id, inspector, bounds, layout, prepaint, window, cx);
    }

    fn a11y_role(&self) -> Option<Role> {
        Some(Role::Status)
    }

    fn write_a11y_info(&self, node: &mut accesskit::Node) {
        // A live node is read out by its value.
        node.set_value(self.words.to_string());
        node.set_live(Live::Polite);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::v1::test;

    #[test]
    fn the_line_is_a_live_node_with_its_words_as_value() {
        let spoken = Spoken {
            line: div().id("chat-unsaved"),
            words: "Not saved".into(),
        };
        let mut node = accesskit::Node::new(spoken.a11y_role().unwrap_or(Role::Unknown));
        spoken.write_a11y_info(&mut node);
        assert_eq!(node.role(), Role::Status);
        assert_eq!(node.live(), Some(Live::Polite));
        assert_eq!(node.value(), Some("Not saved"));
    }
}
