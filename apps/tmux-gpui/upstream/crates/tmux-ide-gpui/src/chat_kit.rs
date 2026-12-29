//! The chat pane's view kit (#910, the visual half of #895). Components take
//! a plain [`model::ViewModel`] and send what the user asks for as
//! [`pane::Event`]s; S4's store fills the one and S5 wires the other to the
//! chat lane and paints the pane over its tmux pane on #865's seam.
//!
//! The app draws it over chat panes (`tmux_snapshot/chat.rs`, #895); the dev
//! gallery and playground draw it from fixtures. Some of its parts are for
//! later cards (pictures, the agent's modes), so not all of it is used yet.
#![allow(dead_code)]

mod composer;
#[cfg(any(test, feature = "visual-capture", feature = "chat-playground"))]
pub(crate) mod fixtures;
#[cfg(feature = "visual-capture")]
pub(crate) mod gallery;
mod header;
pub(crate) mod in_view;
pub(crate) mod keys;
pub(crate) mod mark;
pub(crate) mod model;
mod not_installed;
pub(crate) mod pane;
pub(crate) mod permission;
#[cfg(feature = "chat-playground")]
pub(crate) mod playground;
mod rows;
mod saving;
mod steps;
mod style;
#[cfg(test)]
mod tests;
