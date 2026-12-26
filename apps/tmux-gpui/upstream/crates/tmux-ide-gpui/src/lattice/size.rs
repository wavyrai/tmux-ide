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

/// The row over the sidebar, and Home's header.
pub(crate) const TOP_ROW: f32 = 46.;
/// An icon button in either.
pub(crate) const ICON_BUTTON: f32 = 28.;

pub(crate) const PANE_HEADER: f32 = 36.;
/// An icon button in a pane's header.
pub(crate) const PANE_BUTTON: f32 = 24.;
/// How wide the divider between two panes takes a press.
pub(crate) const DIVIDER_GRAB: f32 = 12.;

/// A session's row on Home.
pub(crate) const HOME_ROW: f32 = 36.;
/// A button with a label.
pub(crate) const BUTTON: f32 = 32.;
/// An icon in a row or a button.
pub(crate) const ICON: f32 = 16.;

/// Corners: panels, then buttons and rows, then small icon buttons.
pub(crate) const PANEL_RADIUS: f32 = 12.;
pub(crate) const BUTTON_RADIUS: f32 = 8.;
pub(crate) const SMALL_RADIUS: f32 = 6.;
