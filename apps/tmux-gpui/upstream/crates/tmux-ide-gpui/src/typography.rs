//! The interface's text (#1132): seven styles, and nothing else. Every size,
//! line height and weight comes from here, written
//! `.typeset(typography::LABEL.medium())`; the test in `typography/check.rs`
//! rejects any other. The terminal's own text is not part of this.
use gpui::{App, FontWeight, Styled, px};

pub(crate) const REGULAR: FontWeight = FontWeight::NORMAL;
pub(crate) const MEDIUM: FontWeight = FontWeight::MEDIUM;
/// Part of the styles that have it, and of nothing else.
const SEMIBOLD: FontWeight = FontWeight::SEMIBOLD;

/// Every size and line height is multiplied by this. 1 until people can
/// choose larger text.
const FACTOR: f32 = 1.;

/// A size and line height in points, and a weight.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Style {
    size: f32,
    line: f32,
    weight: FontWeight,
}

/// The setup guide's title.
pub(crate) const TITLE: Style = Style::new(20., 26., SEMIBOLD);
/// Home, and the title of a dialog.
pub(crate) const HEADING: Style = Style::new(16., 24., SEMIBOLD);
/// The sidebar, a chat, a dialog's and the setup guide's words.
pub(crate) const TEXT: Style = Style::new(14., 20., REGULAR);
/// Home's rows, pane titles, buttons, menus and fields.
pub(crate) const LABEL: Style = Style::new(13., 18., REGULAR);
/// Status words, second lines, hints and tooltips.
pub(crate) const SMALL: Style = Style::new(12., 16., REGULAR);
/// Counts in a circle, keys and step numbers.
pub(crate) const BADGE: Style = Style::new(11., 14., SEMIBOLD);
/// Commands and code outside the terminal, in a monospaced family.
pub(crate) const CODE: Style = Style::new(12., 18., REGULAR);

impl Style {
    const fn new(size: f32, line: f32, weight: FontWeight) -> Self {
        Self { size, line, weight }
    }

    pub(crate) const fn medium(self) -> Self {
        Self::new(self.size, self.line, MEDIUM)
    }

    /// For a document's smaller headings only.
    const fn semibold(self) -> Self {
        Self::new(self.size, self.line, SEMIBOLD)
    }

    pub(crate) const fn size(self) -> f32 {
        self.size * FACTOR
    }

    pub(crate) const fn line(self) -> f32 {
        self.line * FACTOR
    }

    /// The same style no larger than `size`, for a pane's title in a row as
    /// low as a small terminal's line.
    pub(crate) fn at_most(self, size: f32) -> Self {
        let share = (size / self.size()).min(1.);
        Self::new(self.size * share, self.line * share, self.weight)
    }

    /// `around` in this style, to measure words that will be drawn in it.
    pub(crate) fn measured(self, around: gpui::TextStyle) -> gpui::TextStyle {
        gpui::TextStyle {
            font_size: px(self.size()).into(),
            line_height: px(self.line()).into(),
            font_weight: self.weight,
            ..around
        }
    }

    /// For Bezel's text fields and documents, which take a step of Bezel's
    /// own scale and a factor. The products are never above our numbers: a
    /// line of 20.000001 is drawn half a point higher.
    pub(crate) fn metrics(self) -> bezel_theme::Metrics {
        let body = bezel_theme::TextStyle::Body;
        let mut metrics = bezel_theme::Metrics::new(body, self.line / self.size, self.weight)
            .scaled(self.size() / body.painted());
        while metrics.size() > self.size() {
            metrics.scale = metrics.scale.next_down();
        }
        while metrics.line_height() > self.line() {
            metrics.leading = metrics.leading.next_down();
        }
        metrics
    }
}

pub(crate) trait Typeset: Styled + Sized {
    fn typeset(self, style: Style) -> Self {
        self.text_size(px(style.size()))
            .line_height(px(style.line()))
            .font_weight(style.weight)
    }

    /// A weight alone, for a few words inside a line.
    fn weight(self, weight: FontWeight) -> Self {
        self.font_weight(weight)
    }
}

impl<E: Styled> Typeset for E {}

/// Sets documents, an agent's answer and the reader's page, in the app's
/// styles. It acts once; every frame may call it.
pub(crate) fn install(cx: &mut App) {
    struct Installed;
    impl gpui::Global for Installed {}
    if cx.has_global::<Installed>() {
        return;
    }
    cx.set_global(Installed);
    use bezel_markdown::AppExt as _;
    let section = TEXT.semibold().metrics();
    cx.set_typography(bezel_markdown::Typography {
        body: TEXT.metrics(),
        h1: TITLE.metrics(),
        h2: HEADING.metrics(),
        h3: section,
        h4: section,
        code: CODE.metrics(),
        card: SMALL.metrics(),
        caption: SMALL.metrics(),
    });
}

#[cfg(test)]
pub(crate) mod check;
