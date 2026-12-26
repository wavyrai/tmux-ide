//! The approved sizes (#1028), in points: how big things are, where
//! `lattice` says how far apart. The spacing check rejects a size used as a
//! padding, margin or gap.

/// The sidebar's width until the user drags it, and how far they can.
pub(crate) const SIDEBAR: f32 = 275.;
pub(crate) const SIDEBAR_MIN: f32 = 240.;
pub(crate) const SIDEBAR_MAX: f32 = 520.;
/// The least the sidebar leaves for the content beside it.
pub(crate) const CONTENT_MIN: f32 = 320.;
/// A sidebar row.
pub(crate) const SIDEBAR_ROW: f32 = 30.;
/// A machine's heading over its projects: a row under 16 of room.
pub(crate) const SIDEBAR_HEADING: f32 = SIDEBAR_ROW + super::BLOCK;
/// How much of a long name's end fades out.
pub(crate) const NAME_FADE: f32 = 16.;

/// The row over the sidebar, and Home's header.
pub(crate) const TOP_ROW: f32 = 46.;
/// An icon button in either.
pub(crate) const ICON_BUTTON: f32 = 28.;

pub(crate) const PANE_HEADER: f32 = 36.;
/// An icon button in a pane's header.
pub(crate) const PANE_BUTTON: f32 = 24.;
/// The line two panes meet at.
pub(crate) const PANE_LINE: f32 = 1.;
/// How wide the divider between two panes takes a press. At least 9; what
/// reaches past the line stays in the panes' own padding.
pub(crate) const DIVIDER_GRAB: f32 = 12.;

/// A session's row on Home.
pub(crate) const HOME_ROW: f32 = 36.;
/// A button with a label.
pub(crate) const BUTTON: f32 = 32.;
/// An icon in a row or a button.
pub(crate) const ICON: f32 = 16.;

/// Corners. A text button and a filter are pills and an icon button is a
/// circle: GPUI clamps this to half the element's shorter side.
pub(crate) const PILL: f32 = 9999.;
/// A row that takes a fill.
pub(crate) const ROW_RADIUS: f32 = 10.;
/// A menu, a dialog or another card.
pub(crate) const CARD_RADIUS: f32 = 16.;
/// The content's corner beside the sidebar.
pub(crate) const CONTENT_RADIUS: f32 = 12.;
