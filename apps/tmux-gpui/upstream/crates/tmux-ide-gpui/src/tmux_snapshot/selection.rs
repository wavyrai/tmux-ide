//! A selection owns its painted frame; streaming updates cannot change its text.
use super::display_frame::DisplayFrame;
use super::{Error, browser, copy, hit_regions};
use crate::terminal_painter::{Highlight, Tint};

pub(super) struct Capture {
    identity: Option<String>,
    pub frame: DisplayFrame,
    region: copy::Region,
    regions: Vec<hit_regions::Region>,
    anchor: (u16, u16),
    head: (u16, u16),
    pub dragging: bool,
    /// A Shift press on a web link and its press cell. The link opens on
    /// release only while the pointer never left that cell.
    link: Option<(String, (u16, u16))>,
    /// Shared with each frame's paint, so a frame takes a reference, not a
    /// copy.
    pub highlights: std::rc::Rc<[Highlight]>,
}
impl Capture {
    pub fn begin(state: &browser::State, x: f32, y: f32) -> Option<Self> {
        if state.retained_preview {
            return None;
        }
        let frame = state.frame.clone()?;
        let region = state.copy_region.clone()?;
        if !region.valid_view(frame.view(), state.selected_pane.as_deref())
            || !x.is_finite()
            || !y.is_finite()
            || x < f32::from(region.left)
            || y < f32::from(region.top)
            || x >= f32::from(region.left + region.width)
            || y >= f32::from(region.top + region.height)
        {
            return None;
        }
        let anchor = boundary(&region, x, y)?;
        Some(Self {
            identity: state.selection_identity.clone(),
            frame,
            region,
            regions: state.regions.clone(),
            anchor,
            head: anchor,
            dragging: true,
            link: None,
            highlights: std::rc::Rc::new([]),
        })
    }
    /// Records the link under a Shift press at cell coordinates `x`, `y`.
    pub fn with_link(mut self, link: Option<String>, x: f32, y: f32) -> Self {
        self.link = link.map(|url| (url, (x.floor() as u16, y.floor() as u16)));
        self
    }
    /// The link to open on release, if the pointer stayed in its press cell.
    pub fn take_link(&mut self) -> Option<String> {
        self.link.take().map(|(url, _)| url)
    }
    pub fn update(&mut self, x: f32, y: f32) -> Result<(), Error> {
        if self.link.as_ref().is_some_and(|(_, cell)| {
            !x.is_finite()
                || !y.is_finite()
                || x < 0.
                || y < 0.
                || *cell != (x.floor() as u16, y.floor() as u16)
        }) {
            self.link = None;
        }
        let Some(head) = boundary(&self.region, x, y) else {
            return Ok(());
        };
        self.head = head;
        self.highlights = self
            .region
            .spans_view(self.frame.view(), self.anchor, self.head)?
            .into_iter()
            .filter(|(_, columns)| !columns.is_empty())
            .map(|(row, columns)| Highlight {
                row: self.region.top + row,
                columns: (self.region.left + columns.start as u16)
                    ..(self.region.left + columns.end as u16),
                tint: Tint::Selection,
            })
            .collect();
        Ok(())
    }
    pub fn empty(&self) -> bool {
        self.anchor == self.head
    }
    pub fn text(&self) -> Result<String, Error> {
        self.region
            .text_between_view(self.frame.view(), self.anchor, self.head)
    }
    pub fn compatible(&self, state: &browser::State) -> bool {
        if state.retained_preview {
            return false;
        }
        let (Some(frame), Some(region)) = (&state.frame, &state.copy_region) else {
            return false;
        };
        state.selected_pane.as_deref() == Some(self.region.id.as_str())
            && self.regions == state.regions
            && frame.view().width() == self.frame.view().width()
            && frame.view().height() == self.frame.view().height()
            && region.id == self.region.id
            && region.left == self.region.left
            && region.top == self.region.top
            && region.width == self.region.width
            && region.height == self.region.height
    }
}
fn boundary(region: &copy::Region, x: f32, y: f32) -> Option<(u16, u16)> {
    if !x.is_finite() || !y.is_finite() {
        return None;
    }
    let y = y - f32::from(region.top);
    if y < 0. {
        return Some((0, 0));
    }
    if y >= f32::from(region.height) {
        return Some((region.height - 1, region.width));
    }
    Some((
        y.floor() as u16,
        (x - f32::from(region.left))
            .round()
            .clamp(0., f32::from(region.width)) as u16,
    ))
}
#[cfg(test)]
#[path = "selection_tests.rs"]
mod tests;

mod retained;
pub(super) use retained::Saved;
