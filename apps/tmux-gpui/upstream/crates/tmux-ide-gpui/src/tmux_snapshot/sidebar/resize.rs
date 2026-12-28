//! The sidebar's width: dragged at its right edge or moved with the arrow
//! keys, and remembered in `gpui-sidebar.json` (#1028).
use super::*;
use crate::tmux_snapshot::SnapshotView;
use lattice::size::{CONTENT_MIN, SIDEBAR, SIDEBAR_MAX, SIDEBAR_MIN};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

/// The width handle's place among the sidebar's Tab stops.
pub(super) const STOP: usize = 8;
/// How far an arrow key moves the edge.
const STEP: f32 = lattice::GAP;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    version: u8,
    width: f32,
}

pub(in crate::tmux_snapshot) struct Resize {
    /// The width asked for. A window too narrow for it shows less
    /// ([`shown`]) and leaves this alone.
    width: f32,
    /// A held press: how far right of the edge it is.
    grab: Option<f32>,
    /// Whether that press has moved the edge.
    moved: bool,
    path: Option<PathBuf>,
    /// The width the writer last took, while it runs.
    saving: bool,
}
impl Default for Resize {
    fn default() -> Self {
        Self {
            width: SIDEBAR,
            grab: None,
            moved: false,
            path: None,
            saving: false,
        }
    }
}
impl Resize {
    fn load(path: Option<PathBuf>) -> Self {
        Self {
            width: path
                .as_deref()
                .and_then(|path| read(path).ok())
                .unwrap_or(SIDEBAR),
            path,
            ..Self::default()
        }
    }
    #[cfg(any(test, feature = "visual-capture"))]
    pub(in crate::tmux_snapshot) fn set_width(&mut self, width: f32) {
        self.width = width;
    }
    /// Whether the edge is being dragged: tmux is resized once, on release.
    pub(in crate::tmux_snapshot) fn dragging(&self) -> bool {
        self.grab.is_some()
    }
}

/// The width shown for a sidebar asked to be `width` in a window this wide.
fn shown(width: f32, window: f32) -> f32 {
    width
        .min(window - CONTENT_MIN)
        .clamp(SIDEBAR_MIN, SIDEBAR_MAX)
}

fn read(path: &Path) -> io::Result<f32> {
    if !std::fs::metadata(path)?.is_file() {
        return Err(io::Error::other("the sidebar's width must be a file"));
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(1024)
        .read_to_end(&mut bytes)?;
    let saved: Saved = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
    if saved.version != 1 || !(SIDEBAR_MIN..=SIDEBAR_MAX).contains(&saved.width) {
        return Err(io::Error::other("unsupported sidebar width"));
    }
    Ok(saved.width)
}

fn write(path: &Path, width: f32) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("missing preferences parent"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".gpui-sidebar-{}.tmp", std::process::id()));
    let result = (|| {
        let mut file = std::fs::File::create(&temporary)?;
        file.write_all(
            &serde_json::to_vec(&Saved { version: 1, width }).map_err(io::Error::other)?,
        )?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

impl SnapshotView {
    /// Reads the saved width before the first frame, so the sidebar never
    /// opens at one width and jumps to another.
    pub(in crate::tmux_snapshot) fn load_sidebar_width(&mut self) {
        self.sidebar_resize = Resize::load(crate::tmux_snapshot::developer_mode::config_path(
            "gpui-sidebar.json",
        ));
    }

    pub(in crate::tmux_snapshot) fn sidebar_width(&self, window: &Window) -> f32 {
        shown(
            self.sidebar_resize.width,
            f32::from(window.viewport_size().width),
        )
    }

    fn move_sidebar_edge(&mut self, to: f32, window: &Window, cx: &mut Context<Self>) {
        let width = shown(to.round(), f32::from(window.viewport_size().width));
        if width != self.sidebar_width(window) {
            self.sidebar_resize.width = width;
            self.sidebar_resize.moved = true;
            cx.notify();
        }
    }

    /// An arrow key on the focused handle.
    pub(super) fn nudge_sidebar_edge(
        &mut self,
        right: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let step = if right { STEP } else { -STEP };
        self.move_sidebar_edge(self.sidebar_width(window) + step, window, cx);
        self.save_sidebar_width(cx);
    }

    /// Ends a drag whose handle is gone, and its listeners with it: no
    /// mouse-up will. The width asked for stays and is saved.
    pub(in crate::tmux_snapshot) fn drop_sidebar_edge(&mut self, cx: &mut Context<Self>) {
        if self.sidebar_resize.grab.take().is_some() {
            self.save_sidebar_width(cx);
        }
    }

    pub(in crate::tmux_snapshot) fn release_sidebar_edge(&mut self, cx: &mut Context<Self>) {
        self.drop_sidebar_edge(cx);
        cx.notify();
    }

    /// Writes the width if it moved, one write at a time: a change during a
    /// write is written after it.
    fn save_sidebar_width(&mut self, cx: &mut Context<Self>) {
        let resize = &mut self.sidebar_resize;
        if resize.saving || !std::mem::take(&mut resize.moved) {
            return;
        }
        let Some(path) = resize.path.clone() else {
            return;
        };
        resize.saving = true;
        let width = resize.width;
        let task = cx
            .background_executor()
            .spawn(async move { write(&path, width) });
        cx.spawn(async move |view, cx| {
            // A width that can't be saved still holds until the app quits.
            let _ = task.await;
            let _ = view.update(cx, |view, cx| {
                view.sidebar_resize.saving = false;
                if !view.sidebar_resize.dragging() {
                    view.save_sidebar_width(cx);
                }
            });
        })
        .detach();
    }

    /// The handle over the sidebar's right edge. It lies mostly in the pane
    /// card's padding, so it covers no text and leaves the list's scrollbar
    /// its room.
    pub(in crate::tmux_snapshot) fn sidebar_handle(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = self.theme();
        let width = self.sidebar_width(window);
        let dragging = self.sidebar_resize.dragging();
        let step = |right: bool, cx: &mut Context<Self>| {
            let view = cx.entity().downgrade();
            move |_: Option<&accesskit::ActionData>, window: &mut Window, cx: &mut App| {
                let _ = view.update(cx, |view, cx| view.nudge_sidebar_edge(right, window, cx));
            }
        };
        let handle = div()
            .id("sidebar-width")
            .debug_selector(|| "sidebar-width".into())
            .role(Role::Splitter)
            .aria_label("Sidebar width")
            .aria_orientation(Orientation::Vertical)
            .aria_numeric_value(f64::from(width))
            .aria_numeric_value_step(f64::from(STEP))
            .aria_min_numeric_value(f64::from(SIDEBAR_MIN))
            .aria_max_numeric_value(f64::from(SIDEBAR_MAX))
            .on_a11y_action(accesskit::Action::Increment, step(true, cx))
            .on_a11y_action(accesskit::Action::Decrement, step(false, cx))
            .absolute()
            .left(px(width - lattice::NUDGE))
            // Above it the content's top edge moves the window.
            .top(px(lattice::GAP))
            .bottom_0()
            .w(px(lattice::GAP))
            .cursor_col_resize()
            .occlude()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|view, event: &MouseDownEvent, window, cx| {
                    let edge = view.sidebar_width(window);
                    view.sidebar_resize.grab = Some(f32::from(event.position.x) - edge);
                    cx.stop_propagation();
                    cx.notify();
                }),
            )
            .children(dragging.then(|| listeners(cx.entity().downgrade())));
        self.sidebar_focus_control(handle, STOP, &theme)
            .into_any_element()
    }
}

/// Window-wide listeners while the edge is held: the pointer leaves the
/// handle whenever the edge stops at a limit.
fn listeners(view: WeakEntity<SnapshotView>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_, _, window, _| {
            let moved = view.clone();
            window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                if phase != DispatchPhase::Capture {
                    return;
                }
                let _ = moved.update(cx, |view, cx| match view.sidebar_resize.grab {
                    Some(grab) if event.pressed_button == Some(MouseButton::Left) => {
                        view.move_sidebar_edge(f32::from(event.position.x) - grab, window, cx);
                    }
                    // The button came up where the window couldn't see it.
                    Some(_) => view.release_sidebar_edge(cx),
                    None => {}
                });
                cx.stop_propagation();
            });
            window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                if phase == DispatchPhase::Capture && event.button == MouseButton::Left {
                    let _ = view.update(cx, |view, cx| view.release_sidebar_edge(cx));
                    cx.stop_propagation();
                }
            });
        },
    )
    .absolute()
    .size_0()
}

#[cfg(test)]
#[path = "resize_tests.rs"]
mod tests;
