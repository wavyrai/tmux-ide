//! The spacing lattice's named values, in points (#1028). Every padding,
//! margin and gap is one of these, written `px(lattice::GAP)`; the test in
//! `lattice/check.rs` rejects any other. The approved sizes are in
//! [`size`]; other sizes, borders and the terminal's cell stay with their
//! owners.
#![cfg_attr(
    not(test),
    allow(dead_code, reason = "the screens move onto these names in #1028")
)]

/// An optical fix, and nothing else.
pub(crate) const NUDGE: f32 = 2.;
/// Inside a small control.
pub(crate) const TIGHT: f32 = 4.;
/// A button's icon to its label, and between icon buttons in a header.
pub(crate) const SNUG: f32 = 6.;
/// The window's edge, between panes, inside a pane, and a row's icon to
/// its label.
pub(crate) const GAP: f32 = 8.;
/// From a button's side to its label.
pub(crate) const INSET: f32 = 12.;
/// Between blocks on a page, and inside a banner.
pub(crate) const BLOCK: f32 = 16.;
/// Inside a dialog, and between blocks on Home.
pub(crate) const MARGIN: f32 = 24.;

pub(crate) mod size;

#[cfg(test)]
mod check;
#[cfg(test)]
mod source;
