//! The spacing lattice's named values, in points (#1026). Every padding,
//! margin and gap is one of these, written `px(lattice::GAP)`; the test in
//! `lattice/check.rs` rejects any other. Control heights, icon sizes, borders
//! and the terminal's cell are sizes, not spacing, and stay with their owners.
#![cfg_attr(
    not(test),
    allow(dead_code, reason = "the screens move onto these names in #1028")
)]

/// An optical fix, and nothing else.
pub(crate) const NUDGE: f32 = 2.;
/// Inside a small control, between icon buttons and between sidebar rows.
pub(crate) const TIGHT: f32 = 4.;
/// The window's edge, between panes, inside a pane, and an icon to its label.
pub(crate) const GAP: f32 = 8.;
/// From a button's or row's side to its text.
pub(crate) const INSET: f32 = 12.;
/// Between blocks on a page, and inside a banner.
pub(crate) const BLOCK: f32 = 16.;
/// Inside a dialog, and Home's sides.
pub(crate) const MARGIN: f32 = 24.;
/// Above Home's title.
pub(crate) const PAGE: f32 = 32.;

#[cfg(test)]
mod check;
#[cfg(test)]
mod source;
