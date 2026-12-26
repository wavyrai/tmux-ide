//! What Home's header and table show at a given width (#1028): no agent's
//! state is ever cut, and a session's name keeps its room.
use super::*;

/// The page's own sides, at each edge of the table.
pub(super) const PAGE_SIDE: f32 = lattice::BLOCK;
/// The widest the table gets, so a value sits near its name: the mockup's
/// 1120 pt column less its 48 pt sides (#746).
pub(super) const TABLE_MAX: f32 = 1024.;

/// The narrowest a session's name gets beside its agents, and beside a
/// chip without a name: there "Needs input" and "+N" stay whole first.
pub(super) const NAME_MIN: f32 = 96.;
const NAME_LEAST: f32 = 56.;
/// The least an agents column needs for one agent's name and state and a
/// "+N", and for its mark, its state and a "+N".
const AGENT: f32 = 184.;
const AGENT_STATE: f32 = 136.;

/// The table's columns. From the narrowest up, each width is what its
/// columns take with a name at [`NAME_MIN`] and one whole agent.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Tracks {
    /// Windows and panes, or in less room the panes alone.
    pub layout: Option<Layout>,
    /// When it was last active, and the keyboard row's hint.
    pub last_active: bool,
    /// How many agents show before "+N".
    pub agents: usize,
    pub agent_names: bool,
    pub agents_min: f32,
    pub name_min: f32,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Layout {
    Whole,
    Panes,
}
impl Layout {
    pub fn width(self) -> f32 {
        match self {
            Self::Whole => 150.,
            Self::Panes => 64.,
        }
    }
}

pub(super) fn tracks(table: f32) -> Tracks {
    let (layout, last_active, agents, agent_names) = match table {
        986.. => (Some(Layout::Whole), true, 2, true),
        680.0..986. => (Some(Layout::Whole), true, 1, true),
        580.0..680. => (Some(Layout::Panes), true, 1, true),
        370.0..580. => (None, false, 1, true),
        _ => (None, false, 1, false),
    };
    Tracks {
        layout,
        last_active,
        agents,
        agent_names,
        agents_min: if agent_names { AGENT } else { AGENT_STATE },
        name_min: if agent_names { NAME_MIN } else { NAME_LEAST },
    }
}

/// How much of itself Home's header writes out; it is always one line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Header {
    /// Only the title and the agents that wait keep their words.
    Icons,
    /// New session keeps its words too.
    Short,
    Whole,
}
pub(super) fn header(home: f32) -> Header {
    match home {
        600.0.. => Header::Whole,
        430.0..600. => Header::Short,
        _ => Header::Icons,
    }
}

impl SnapshotView {
    /// Home's width: the window's less the sidebar and the card's margins.
    pub(super) fn home_width(&self, window: &Window) -> f32 {
        let sidebar = if self.sidebar_shown(window) {
            self.sidebar_width(window)
        } else {
            lattice::GAP
        };
        f32::from(window.viewport_size().width) - sidebar - lattice::GAP
    }

    pub(super) fn table_tracks(&self, window: &Window) -> Tracks {
        tracks((self.home_width(window) - 2. * PAGE_SIDE).min(TABLE_MAX))
    }
}
