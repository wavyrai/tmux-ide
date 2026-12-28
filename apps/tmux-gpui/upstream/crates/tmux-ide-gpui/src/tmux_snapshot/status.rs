//! The four status colours (#1076), the same in every theme: the app is
//! grey, and colour says what an agent is doing. This is their only source;
//! a site moves one only as far as it must to read on what it is drawn on.
use crate::config::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Status {
    /// Blue, and the only thing in the app that is.
    Working,
    NeedsInput,
    Done,
    Failed,
}

impl Status {
    #[cfg(test)]
    pub(crate) const ALL: [Self; 4] = [Self::Working, Self::NeedsInput, Self::Done, Self::Failed];

    /// The colour on a dark or a light theme, before inking.
    pub(crate) fn color(self, theme: &Theme) -> u32 {
        let (dark, light) = match self {
            Self::Working => (0x7ab0ff, 0x1f5fbf),
            Self::NeedsInput => (0xf2b84b, 0x865600),
            Self::Done => (0x58c492, 0x1a7146),
            Self::Failed => (0xff8a7f, 0xb3352a),
        };
        if crate::contrast::luminance(theme.background) < 0.5 {
            dark
        } else {
            light
        }
    }

    /// The colour as text on the window, a pane and their rows.
    pub(crate) fn ink(self, theme: &Theme) -> u32 {
        crate::contrast::tint(
            self.color(theme),
            &super::design::solid_plates(theme),
            super::ink::TARGET,
        )
    }
}
