use super::Error;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
const SAFE: u64 = (1_u64 << 53) - 1;

/// A value a later daemon added reads as none, as when it is absent (#1190).
fn known<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    use serde::de::{IntoDeserializer, value::Error};
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| T::deserialize(IntoDeserializer::<Error>::into_deserializer(value)).ok()))
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BorderStatus {
    Top,
    Bottom,
    #[default]
    #[serde(other)]
    Off,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModeKeys {
    Emacs,
    Vi,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DisplayNameSource {
    Manual,
    Agent,
    Process,
    Title,
    Generated,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LayoutPane {
    pub pane: Option<String>,
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_icon: Option<String>,
    /// A Markdown reader pane (#756): only the file name, never its path. A
    /// badge this app can't accept is dropped; the layout still stands.
    #[serde(
        default,
        deserialize_with = "ReaderBadge::lenient",
        skip_serializing_if = "Option::is_none"
    )]
    pub reader: Option<ReaderBadge>,
    /// Which browser runs in the pane (#718), sent only under capability
    /// 123; `None` for any other pane. A kind this app does not know reads
    /// as none, and the layout still stands.
    #[serde(
        default,
        deserialize_with = "BrowserKind::lenient",
        skip_serializing_if = "Option::is_none"
    )]
    pub browser_kind: Option<BrowserKind>,
    /// A chat pane (#895), sent only under capability 125: which chat the
    /// pane shows and its agent. A badge this app can't read is dropped,
    /// and the pane shows as a terminal; the layout still stands.
    #[serde(
        default,
        deserialize_with = "ChatBadge::lenient",
        skip_serializing_if = "Option::is_none"
    )]
    pub chat: Option<ChatBadge>,
    #[serde(default, deserialize_with = "known")]
    pub display_name_source: Option<DisplayNameSource>,
    pub left: usize,
    pub top: usize,
    pub width: usize,
    pub height: usize,
    pub active: bool,
}
/// A browser pane's kind (#718): `Native` publishes the header's controls,
/// `Plain` is a terminal browser without them.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BrowserKind {
    Native,
    Plain,
}
impl BrowserKind {
    fn lenient<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        let value = Option::<serde_json::Value>::deserialize(deserializer)?;
        Ok(value.and_then(|value| serde_json::from_value(value).ok()))
    }
}
/// A chat pane's badge (contracts `ChatPaneBadgeSchemaZ`).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatBadge {
    pub chat_id: crate::tmux_daemon::ChatId,
    pub harness: crate::tmux_daemon::ChatHarness,
}
impl ChatBadge {
    /// Any malformed badge, or one for an agent this app does not know,
    /// reads as no badge.
    fn lenient<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        let value = Option::<serde_json::Value>::deserialize(deserializer)?;
        Ok(value
            .and_then(|value| serde_json::from_value::<Self>(value).ok())
            .filter(|badge| badge.harness != crate::tmux_daemon::ChatHarness::Unknown))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReaderBadge {
    pub name: String,
}
impl ReaderBadge {
    /// Any malformed or unacceptable badge reads as no badge.
    fn lenient<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        let value = Option::<serde_json::Value>::deserialize(deserializer)?;
        Ok(value
            .and_then(|value| serde_json::from_value::<Self>(value).ok())
            .filter(Self::valid))
    }
    fn valid(&self) -> bool {
        !self.name.is_empty()
            && self.name.chars().count() <= 255
            && !self.name.contains('/')
            && !self.name.chars().any(char::is_control)
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    #[serde(rename = "type")]
    kind: String,
    pub semantic_window_id: Option<String>,
    pub window_name: Option<String>,
    pub current_window: bool,
    pub cols: usize,
    pub rows: usize,
    pub zoomed: bool,
    #[serde(default)]
    pub pane_border_status: BorderStatus,
    #[serde(
        default,
        deserialize_with = "known",
        skip_serializing_if = "Option::is_none"
    )]
    pub mode_keys: Option<ModeKeys>,
    pub panes: Vec<LayoutPane>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowLink {
    pub link_id: String,
    pub semantic_window_id: String,
    pub display_index: u64,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowLinks {
    pub live_session_id: String,
    pub link_revision: u64,
    pub active_link_id: String,
    pub links: Vec<WindowLink>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LayoutSnapshot {
    #[serde(rename = "type")]
    kind: String,
    pub topology_epoch: u64,
    pub layouts: Vec<Layout>,
    pub window_links: WindowLinks,
}

/// The most windows one layout snapshot may show: as many as window links.
/// A window stream (#806) sees every window of a session that may have more
/// windows than one stream has panes.
pub(super) const MAX_WINDOWS: usize = 256;
pub(crate) fn identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !matches!(value, "__proto__" | "prototype" | "constructor")
        && !value.starts_with("terminal.discovered.")
}
fn display(value: &str) -> bool {
    value.encode_utf16().count() <= 256 && !value.contains(['\0', '\r', '\n'])
}
fn opaque(value: &str, prefix: &str, length: usize) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == length
            && suffix
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
impl Layout {
    pub(super) fn validate(&self) -> Result<(), Error> {
        if self.kind != "layout"
            || self
                .semantic_window_id
                .as_ref()
                .is_some_and(|id| !identity(id))
            || self.window_name.as_ref().is_some_and(|name| !display(name))
        {
            return Err(Error::Identity);
        }
        if !(1..=4096).contains(&self.cols)
            || !(1..=4096).contains(&self.rows)
            || self.panes.len() > 64
        {
            return Err(Error::Bounds);
        }
        for pane in &self.panes {
            if pane.browser_icon.as_ref().is_some_and(|icon| {
                !icon.is_empty()
                    && (icon.len() != 2048
                        || !icon
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            }) {
                return Err(Error::Bounds);
            }
            if pane.pane.as_ref().is_some_and(|id| !identity(id))
                || pane
                    .display_name
                    .as_ref()
                    .is_some_and(|name| !display(name))
            {
                return Err(Error::Identity);
            }
            if pane.left > 4096
                || pane.top > 4096
                || !(1..=4096).contains(&pane.width)
                || !(1..=4096).contains(&pane.height)
            {
                return Err(Error::Bounds);
            }
        }
        Ok(())
    }
    pub fn content_rect(&self, pane: &LayoutPane) -> (usize, usize) {
        let top = self.pane_border_status == BorderStatus::Top && pane.top == 0;
        let bottom =
            self.pane_border_status == BorderStatus::Bottom && pane.top + pane.height == self.rows;
        (
            pane.top + usize::from(top),
            pane.height.saturating_sub(usize::from(top || bottom)),
        )
    }
}
impl LayoutSnapshot {
    pub(super) fn validate(&self) -> Result<(), Error> {
        if self.kind != "layout-snapshot"
            || self.topology_epoch > SAFE
            || self.layouts.is_empty()
            || self.layouts.len() > MAX_WINDOWS
        {
            return Err(Error::Bounds);
        }
        let mut windows = BTreeMap::new();
        let mut panes = BTreeSet::new();
        let mut currents = 0;
        for layout in &self.layouts {
            layout.validate()?;
            let id = layout
                .semantic_window_id
                .as_deref()
                .ok_or(Error::Identity)?;
            if windows.insert(id, layout).is_some() {
                return Err(Error::Identity);
            }
            currents += usize::from(layout.current_window);
            for pane in &layout.panes {
                if !panes.insert(pane.pane.as_deref().ok_or(Error::Identity)?) {
                    return Err(Error::Identity);
                }
            }
        }
        if currents != 1 {
            return Err(Error::Identity);
        }
        let links = &self.window_links;
        if !opaque(&links.live_session_id, "live-session.", 20)
            || links.link_revision > SAFE
            || !opaque(&links.active_link_id, "window-link.", 32)
            || links.links.is_empty()
            || links.links.len() > 256
        {
            return Err(Error::Identity);
        }
        let mut ids = BTreeSet::new();
        let mut indexes = BTreeSet::new();
        let mut linked = BTreeSet::new();
        for link in &links.links {
            if !opaque(&link.link_id, "window-link.", 32)
                || !identity(&link.semantic_window_id)
                || link.display_index > SAFE
                || !ids.insert(&link.link_id)
                || !indexes.insert(link.display_index)
            {
                return Err(Error::Identity);
            }
            let layout = windows
                .get(link.semantic_window_id.as_str())
                .ok_or(Error::Identity)?;
            if link.link_id == links.active_link_id && !layout.current_window {
                return Err(Error::Identity);
            }
            linked.insert(link.semantic_window_id.as_str());
        }
        if !ids.contains(&links.active_link_id) || linked.len() != windows.len() {
            return Err(Error::Identity);
        }
        Ok(())
    }
}
