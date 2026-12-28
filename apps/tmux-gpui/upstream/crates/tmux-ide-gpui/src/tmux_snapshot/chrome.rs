//! The window's chrome material, from Bezel: the platform blurs what is behind
//! the window, and the palette's frost paints the sidebar and titlebar over it.
//! Terminal panes stay opaque. Reduce Transparency and Increase Contrast turn
//! the material off. Reduce Motion turns Bezel's motion off (#761).
use gpui::{App, Window, WindowBackgroundAppearance};
#[cfg(target_os = "macos")]
mod macos;

/// The one place the window's background is set, so tests can see what the
/// window was actually told.
fn set_window_background(window: &mut Window, background: WindowBackgroundAppearance) {
    #[cfg(test)]
    PASSED.with(|passed| passed.set(Some(background)));
    window.set_background_appearance(background);
}

#[cfg(test)]
thread_local! {
    static PASSED: std::cell::Cell<Option<WindowBackgroundAppearance>> =
        const { std::cell::Cell::new(None) };
}

/// The background last passed to a window on this thread.
#[cfg(test)]
pub(super) fn passed_to_window() -> Option<WindowBackgroundAppearance> {
    PASSED.with(std::cell::Cell::get)
}

#[derive(Default)]
pub(super) struct Chrome {
    applied: Option<WindowBackgroundAppearance>,
    allowed: bool,
    /// macOS "Increase contrast", as of the last [`Self::refresh`].
    contrast: bool,
    /// Tests and offscreen captures stand in for it here.
    #[cfg(any(test, feature = "visual-capture"))]
    forced_contrast: Option<bool>,
    /// The user's "Opaque window" switch (setup guide, Look).
    pub(super) opaque: super::opaque_window::Setting,
    #[cfg(target_os = "macos")]
    watcher: Option<macos::Watcher>,
    /// Wakes the window's idle UI task when the settings change (#714).
    #[cfg(target_os = "macos")]
    wake: macos::Wake,
    /// Tests stand in for the accessibility settings here.
    #[cfg(test)]
    forced: Option<bool>,
    /// Tests and offscreen captures stand in for Reduce Motion here. Unset,
    /// tests draw with motion reduced, so every frame they paint is the
    /// settled one.
    #[cfg(any(test, feature = "visual-capture"))]
    forced_motion: Option<bool>,
}
impl Chrome {
    /// Calls `wake` when the accessibility settings change.
    pub(super) fn on_change(&self, wake: impl Fn() + Send + Sync + 'static) {
        #[cfg(target_os = "macos")]
        let _ = self.wake.set(Box::new(wake));
        #[cfg(not(target_os = "macos"))]
        let _ = wake;
    }

    /// What the accessibility watcher does when macOS reports a change.
    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn simulate_settings_change(&self) {
        if let Some(wake) = self.wake.get() {
            wake();
        }
    }

    /// Whether accessibility settings allow translucent chrome, as of the last
    /// [`Self::sync`]. Every caller of `design::prepare` in one frame passes
    /// this, so they agree on the palette.
    pub(super) fn allowed(&self) -> bool {
        self.allowed
    }

    /// Whether macOS "Increase contrast" is on, as of the last
    /// [`Self::refresh`].
    pub(super) fn contrast_increased(&self) -> bool {
        #[cfg(any(test, feature = "visual-capture"))]
        {
            self.forced_contrast.unwrap_or(false)
        }
        #[cfg(not(any(test, feature = "visual-capture")))]
        {
            self.contrast
        }
    }

    /// Draws as if macOS "Increase contrast" were `on`.
    #[cfg(any(test, feature = "visual-capture"))]
    pub(super) fn force_contrast(&mut self, on: bool) {
        self.forced_contrast = Some(on);
    }

    /// Reads the accessibility settings. Runs once per render, before the
    /// palette is prepared.
    /// "Opaque window" counts as a setting that doesn't allow it.
    pub(super) fn refresh(&mut self) -> bool {
        #[cfg(test)]
        if let Some(allowed) = self.forced {
            self.allowed = allowed && !self.opaque.enabled;
            return self.allowed;
        }
        #[cfg(target_os = "macos")]
        {
            if self.watcher.is_none() {
                self.watcher = macos::Watcher::new(self.wake.clone());
                // Wake and network changes, once per process (reconnect).
                super::connection::network_watch::start();
            }
            self.allowed = macos::translucency_allowed();
            self.contrast = macos::contrast_increased();
        }
        self.allowed &= !self.opaque.enabled;
        self.allowed
    }

    /// Hands macOS "Reduce motion" to gpui (#761), which then draws every
    /// Bezel entrance at its end state and schedules no frames for it. Runs
    /// once per render, before the chrome is built; the accessibility
    /// watcher redraws the view when the setting changes.
    pub(super) fn sync_motion(&self, cx: &mut App) {
        use bezel_motion::AppExt as _;
        let reduced = self.motion_reduced();
        if cx.reduced_motion() != reduced {
            cx.set_reduced_motion(reduced);
        }
    }

    fn motion_reduced(&self) -> bool {
        #[cfg(test)]
        {
            self.forced_motion.unwrap_or(true)
        }
        #[cfg(not(test))]
        {
            #[cfg(feature = "visual-capture")]
            if let Some(reduced) = self.forced_motion {
                return reduced;
            }
            #[cfg(target_os = "macos")]
            {
                macos::motion_reduced()
            }
            #[cfg(not(target_os = "macos"))]
            {
                false
            }
        }
    }

    /// Draws as if macOS "Reduce motion" were `reduced`.
    #[cfg(any(test, feature = "visual-capture"))]
    pub(super) fn force_motion(&mut self, reduced: bool) {
        self.forced_motion = Some(reduced);
    }

    /// Puts the window's background where the installed palette wants it:
    /// blurred behind frosted chrome, or opaque. Returns whether the chrome
    /// is frosted.
    pub(super) fn sync(&mut self, window: &mut Window, cx: &App) -> bool {
        let theme = bezel_theme::Theme::of(cx);
        let wanted = theme.window_background_appearance();
        if self.applied != Some(wanted) {
            set_window_background(window, wanted);
            self.applied = Some(wanted);
        }
        theme.vibrancy
    }

    /// Answers [`Self::refresh`] as if the accessibility settings said
    /// `allowed`.
    #[cfg(test)]
    pub(super) fn force(&mut self, allowed: bool) {
        self.forced = Some(allowed);
    }

    /// True once after the accessibility settings change, so the view redraws.
    pub(super) fn take_policy_change(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.watcher.as_ref().is_some_and(macos::Watcher::take)
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
}
