//! The first session on the machine Home shows, when no tmux server runs there
//! (#1095). The button and every notice name that machine.
use super::*;
use browser::remote_session::{Next, RemoteSession};

/// The button's text and what it says to assistive tools.
pub(super) fn words(next: &Next, machine: &str) -> (String, String) {
    match next {
        Next::New { .. } => (
            format!("{NEW_SESSION} on {machine}"),
            format!("Create a session on {machine}"),
        ),
        Next::Again { .. } => (
            "Try again".into(),
            format!("Try again to create the session on {machine}"),
        ),
    }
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
    fn remote_session_click(
        &mut self,
        request: u64,
        clicked: &Next,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if request != self.browser_request || self.remote_next() != Some(clicked) {
            return;
        }
        let (action, again) = match clicked {
            Next::New { action } => (action.clone(), false),
            Next::Again { action } => (action.clone(), true),
        };
        let command = browser::Command::CreateRemoteSession {
            request,
            action: action.clone(),
            again,
        };
        let remote = self.browser_state.remote_session.as_ref();
        let machine = remote.map_or("", |remote| &remote.machine);
        let asked = Asked::Remote {
            label: words(clicked, &crate::notifications::safe_text(machine, 160)).0,
            notice: remote.and_then(|remote| remote.notice.clone()),
        };
        self.take_offer(action, command, asked, window, cx);
    }
    /// The last click's outcome, and the button. None for this Mac.
    pub(super) fn remote_session_controls(&self, cx: &mut Context<Self>) -> Option<Div> {
        let RemoteSession {
            machine,
            busy,
            notice,
            next: _,
        } = self.browser_state.remote_session.as_ref()?;
        let palette = super::super::design::palette(&self.theme());
        // What stood over the button stays until there is an answer, and the
        // button says that it is asked: nothing moves.
        let asked = match &self.new_session_asked {
            Asked::Remote { label, notice } if self.creating_session() => Some((label, notice)),
            _ => None,
        };
        let notice = match asked {
            Some((_, before)) => before.as_ref(),
            None => notice.as_ref().filter(|_| !*busy),
        };
        let notice = notice.map(|notice| {
            palette
                .warning_note(crate::notifications::safe_text(notice, 256))
                .mt_0()
                .px(px(crate::lattice::GAP))
                .py(px(crate::lattice::TIGHT))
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
            .on_click(cx.listener(move |view, click, window, cx| {
                if first_press(click) {
                    view.remote_session_click(request, &next, window, cx);
                }
            }))
        });
        let button = button.or_else(|| {
            let (label, _) = asked?;
            let style = controls::ButtonStyle::Primary;
            Some(creating("home-remote-session", label.clone(), style, &palette).self_start())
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
