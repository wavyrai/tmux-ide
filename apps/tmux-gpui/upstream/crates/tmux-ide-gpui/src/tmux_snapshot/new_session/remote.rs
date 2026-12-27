//! The first session on the machine Home shows, when no tmux server runs there
//! (#1095). The button, the form and every notice name that machine.
use super::*;
use browser::remote_session::{Next, RemoteSession};

/// The button's text and what it says to assistive tools.
pub(super) fn words(next: &Next, machine: &str) -> (String, String) {
    match next {
        Next::New { .. } => (
            format!("New session on {machine}…"),
            format!("Create a session on {machine}"),
        ),
        Next::Again { .. } => (
            "Try again".into(),
            format!("Try again to create the session on {machine}"),
        ),
    }
}
/// The form's title.
pub(super) fn title(machine: &str) -> String {
    let machine = crate::notifications::safe_text(machine, 160);
    format!("First session on {machine}")
}

impl SnapshotView {
    /// What a click may do for the machine Home shows, now.
    fn remote_next(&self) -> Option<&Next> {
        (self.browser_commands.is_some()
            && self.presence.ready()
            && self.browser_state.surface == browser::Surface::Home
            && self.browser_state.home_phase == browser::HomePhase::Live
            && self.browser_state.request == self.browser_request
            && self.new_session_queued.is_none())
        .then_some(self.browser_state.remote_session.as_ref()?.next.as_ref()?)
    }
    pub(super) fn remote_offered(&self, action: &str) -> bool {
        matches!(self.remote_next(), Some(Next::New { action: now }) if now == action)
    }
    pub(super) fn remote_machine(&self) -> Option<&str> {
        self.browser_state
            .remote_session
            .as_ref()
            .map(|remote| remote.machine.as_str())
    }
    fn remote_session_click(
        &mut self,
        request: u64,
        clicked: &Next,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request
            || self.new_session.is_some()
            || self.remote_next() != Some(clicked)
        {
            return;
        }
        match clicked {
            Next::New { action } => {
                self.begin_session_dialog(request, Target::Remote(action.clone()), window, cx);
            }
            Next::Again { action } => {
                let command = browser::Command::CreateRemoteSession {
                    request,
                    action: action.clone(),
                    name: None,
                };
                if (self.browser_commands.as_ref())
                    .is_some_and(|sender| sender.try_send(command).is_ok())
                {
                    self.new_session_queued = Some(Queued {
                        request,
                        revision: 0,
                        offer: Some(action.clone()),
                    });
                    cx.notify();
                }
            }
        }
    }
    /// The last click's outcome, and the button. None for this Mac.
    pub(super) fn remote_session_controls(&self, cx: &mut Context<Self>) -> Option<Div> {
        let RemoteSession {
            machine,
            busy,
            notice,
            ..
        } = self.browser_state.remote_session.as_ref()?;
        let palette = super::super::design::palette(&self.theme());
        let notice = notice.as_ref().map(|notice| {
            let text = crate::notifications::safe_text(notice, 256);
            let strip = if *busy {
                div().child(text)
            } else {
                palette
                    .warning_note(text)
                    .mt_0()
                    .px(px(crate::lattice::GAP))
                    .py(px(crate::lattice::TIGHT))
            };
            strip
                .debug_selector(|| "home-remote-session-notice".into())
                .min_w_0()
                .w_full()
        });
        let request = self.browser_request;
        let machine = crate::notifications::safe_text(machine, 160);
        let button = self.remote_next().cloned().map(|next| {
            let (label, says) = words(&next, &machine);
            let icon = match next {
                Next::New { .. } => controls::Icon::Plus,
                Next::Again { .. } => controls::Icon::Refresh,
            };
            controls::worded_button(
                "home-remote-session",
                Some(label.into()),
                says.into(),
                icon,
                controls::ButtonStyle::Primary,
                &palette,
            )
            .self_start()
            .on_click(cx.listener(move |view, _, window, cx| {
                view.remote_session_click(request, &next, window, cx);
            }))
        });
        Some(
            div()
                .w_full()
                .flex()
                .flex_col()
                .items_start()
                .gap(px(crate::lattice::GAP))
                .children(notice)
                // A clicked button keeps its place until the machine answers:
                // the sessions below must not rise under a second click.
                .when(button.is_none() && self.creating_session(), |body| {
                    body.child(div().h(px(controls::CONTROL_HEIGHT)))
                })
                .children(button),
        )
    }
}
