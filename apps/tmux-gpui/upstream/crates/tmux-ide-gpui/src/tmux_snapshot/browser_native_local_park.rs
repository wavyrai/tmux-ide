//! #978: Home parks the open route when its stream offered capability 126,
//! instead of closing it; the terminal loop keeps the stream warm for
//! [`PARK`]. Opening the same live session of the same server generation
//! within it resumes the route: no open, no issue, no new stream. Anything
//! else that ends a route (another session, a refresh, another machine, a
//! recovery) closes the parked one too (`Local::close`).
//!
//! An SSH route parks as a local one does: Home keeps a forward that still
//! answers (`CatalogSource::reset`, #886), and a stream whose forward was
//! replaced fails while parked, so Back asks for a new stream as a drop does.
use super::{Choice, Error, Event, Incoming, Local, Route, Target};
use std::time::{Duration, Instant};

/// How long a parked route waits for Back: the terminal loop's `PARK_MS`.
pub(super) const PARK: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct Park {
    /// The open route whose stream offered 126, by id: it may be parked.
    pub(super) parkable: Option<String>,
    pub(super) parked: Option<Parked>,
}
pub(super) struct Parked {
    route: Route,
    panes: Vec<Choice>,
    selected: Option<String>,
    until: Instant,
}
impl Park {
    pub(super) fn target(&self) -> Option<&Target> {
        self.parked.as_ref().map(|parked| &parked.route.target)
    }
    /// The parked route, when Back to `target` may resume it now: the same
    /// live session of the same server generation, within its minute, and
    /// no other pane asked for. It is taken; any other stays for `close`.
    fn resumable(&mut self, target: &Target, preferred: Option<&str>) -> Option<Parked> {
        self.parked.take_if(|parked| {
            parked.route.target.live == target.live
                && parked.route.target.scope == target.scope
                && Instant::now() < parked.until
                && preferred.is_none_or(|pane| parked.selected.as_deref() == Some(pane))
        })
    }
}
impl Local {
    /// The window's Home: the open route is parked when it may be (its
    /// stream offered 126), and closed as before otherwise.
    pub(super) fn home_parking(&mut self, request: u64) -> Result<(), Error> {
        let parkable = self.park.parkable.take();
        let route = self
            .active
            .take_if(|route| parkable.as_deref() == Some(route.id.as_str()));
        let panes = std::mem::take(&mut self.state.panes);
        let selected = self.state.selected_pane.clone();
        self.home(request)?;
        if let Some(route) = route {
            self.emit(Incoming::Handoff(Event::Park {
                id: route.id.clone(),
                request: route.request,
            }))?;
            self.park.parked = Some(Parked {
                route,
                panes,
                selected,
                until: Instant::now() + PARK,
            });
        }
        Ok(())
    }
    /// Closes the parked route, if any: it is not coming back.
    pub(super) fn close_parked(&mut self) -> Result<(), Error> {
        if let Some(Parked { route, .. }) = self.park.parked.take() {
            self.emit(Incoming::Handoff(Event::Close {
                version: 1,
                id: route.id,
                request: route.request,
            }))?;
        }
        Ok(())
    }
    /// The parked route, taken when opening `target` may resume it.
    pub(super) fn take_resumable(
        &mut self,
        target: &Target,
        preferred: Option<&str>,
    ) -> Option<Parked> {
        self.park.resumable(target, preferred)
    }
    /// Back: the parked route is the open one again, as `request`. The
    /// terminal loop shows its stream again; nothing is asked of the daemon.
    pub(super) fn resumed(&mut self, parked: Parked) -> Result<(), Error> {
        let Parked {
            mut route,
            panes,
            selected,
            ..
        } = parked;
        let request = self.state.request;
        route.request = request;
        self.state.selected_pane = selected.clone();
        self.state.panes = panes;
        self.state.status = "Connecting terminal".into();
        self.publish()?;
        self.emit(Incoming::Handoff(Event::Resume {
            id: route.id.clone(),
            request,
            live_session_id: route.target.live.clone(),
            generation: route.target.scope.generation.clone(),
            pane: selected.unwrap_or_default(),
        }))?;
        self.park.parkable = Some(route.id.clone());
        self.active = Some(route);
        Ok(())
    }
}

#[cfg(test)]
#[path = "browser_native_local_park_tests.rs"]
mod tests;
