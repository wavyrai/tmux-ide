//! The Mac woke, or its network changed (reconnect, 19 Nov 2026). Either can
//! leave a stream on a link that died without closing, and either is the
//! moment a reconnect that waits out its backoff should try again.
//!
//! - Every open pane stream is probed at once
//!   (`herdr_client::tmux_stream::probe_all`): a dead link is found within
//!   the stream's pong limit (5 s), and keys typed meanwhile are held. Every
//!   catalog lane (Home, the sidebar, saved machines) is probed the same way
//!   (`herdr_client::tmux_daemon::probe_catalog_lanes`). Every saved
//!   machine's SSH route is probed too (`probe_routes`): one that fails, or
//!   misses twice, is replaced at once rather than after ssh's 45 s
//!   keep-alive (card #886).
//! - When the network is usable again (and on wake), the epoch moves on. A
//!   catalog recovery that is waiting reads it on its next tick and tries now
//!   (`browser_native_local_reconnect.rs`, and Home's and a session's
//!   catalog lane in `browser_native_local_home_recovery.rs`).
//!
//! - Both also allow each machine that refused the SSH sign-in one new try, as
//!   does a return to the app after a minute in the background.
//!
//! Sources: `NSWorkspaceDidWakeNotification`, the app's own activation, and Network.framework's path
//! monitor through its C API. Both callbacks touch only atomics and the
//! stream registry.
use std::{
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

static EPOCH: AtomicU64 = AtomicU64::new(0);
/// Returns to the app after a while away.
static RETURNS: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
thread_local! {
    /// Tests run side by side: each thread has its own wakes and returns.
    static TEST_EPOCH: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static TEST_RETURNS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}
/// One change of network is told in several updates within this time.
const SETTLES: Duration = Duration::from_secs(10);
/// How long the app must have been in the background for a return to count.
const AWAY: Duration = Duration::from_secs(60);

/// Moves on each time the Mac wakes or the network becomes usable again.
pub(in crate::tmux_snapshot) fn epoch() -> u64 {
    #[cfg(test)]
    return TEST_EPOCH.with(std::cell::Cell::get);
    #[cfg(not(test))]
    EPOCH.load(Ordering::Acquire)
}

/// Moves on with [`epoch`], and when a person comes back to the app after a
/// minute or more: a machine that refused the sign-in is then tried once
/// (`browser_native_local_blocked.rs`).
pub(in crate::tmux_snapshot) fn sign_in_epoch() -> u64 {
    #[cfg(test)]
    let returns = TEST_RETURNS.with(std::cell::Cell::get);
    #[cfg(not(test))]
    let returns = RETURNS.load(Ordering::Acquire);
    epoch() + returns
}

/// When the app went to the background. Counted for the app, not a window:
/// going from one window to the other is no return.
struct Background(Option<Instant>);
impl Background {
    fn left(&mut self, now: Instant) {
        self.0.get_or_insert(now);
    }
    /// Whether this return ends a while away.
    fn returned(&mut self, now: Instant) -> bool {
        self.0
            .take()
            .is_some_and(|left| now.saturating_duration_since(left) >= AWAY)
    }
}
static BACKGROUND: Mutex<Background> = Mutex::new(Background(None));
fn app_left(now: Instant) {
    BACKGROUND
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .left(now);
}
fn app_returned(now: Instant) {
    let mut background = BACKGROUND.lock().unwrap_or_else(PoisonError::into_inner);
    if background.returned(now) {
        herdr_client::tmux_daemon::retry_sign_ins_once(Duration::ZERO);
        RETURNS.fetch_add(1, Ordering::AcqRel);
    }
}

/// The Mac woke, or the network is usable again: probe every stream and let
/// a waiting recovery try now. A sign-in refused within `settle` is not tried
/// again for it.
pub(super) fn usable_again(settle: Duration) {
    // Before the epoch: who reads the new one finds the try it may make.
    herdr_client::tmux_daemon::retry_sign_ins_once(settle);
    EPOCH.fetch_add(1, Ordering::AcqRel);
    probe();
}

/// The network changed, but is not usable: probe the streams, which then end
/// within the pong limit if their link went with it.
fn changed() {
    probe();
}

/// One dead-link check for every link: the pane streams and the catalog
/// lanes behind Home, the sidebar and saved machines (card #876).
fn probe() {
    herdr_client::tmux_stream::probe_all();
    herdr_client::tmux_daemon::probe_catalog_lanes();
    herdr_client::tmux_daemon::probe_routes();
}

/// Starts watching, once per process, on the main thread.
pub(in crate::tmux_snapshot) fn start() {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        static STARTED: std::sync::Once = std::sync::Once::new();
        STARTED.call_once(macos::start);
    }
}

#[cfg(all(target_os = "macos", not(test)))]
mod macos {
    use objc2_app_kit::NSWorkspace;
    use std::{
        ffi::c_void,
        sync::atomic::{AtomicU32, Ordering},
    };

    /// `nw_path_status_satisfied`.
    const SATISFIED: i32 = 1;

    #[allow(unsafe_code)] // Network.framework C API, called only in `path` below.
    #[link(name = "Network", kind = "framework")]
    unsafe extern "C" {
        fn nw_path_monitor_create() -> *mut c_void;
        fn nw_path_monitor_set_update_handler(
            monitor: *mut c_void,
            handler: &block2::Block<dyn Fn(*mut c_void)>,
        );
        fn nw_path_monitor_set_queue(monitor: *mut c_void, queue: *mut c_void);
        fn nw_path_monitor_start(monitor: *mut c_void);
        fn nw_path_get_status(path: *mut c_void) -> i32;
    }
    #[allow(unsafe_code)] // libdispatch, called only in `path` below.
    unsafe extern "C" {
        fn dispatch_queue_create(label: *const std::ffi::c_char, attr: *mut c_void) -> *mut c_void;
    }

    pub(super) fn start() {
        wake();
        activation();
        path();
    }

    /// `NSWorkspaceDidWakeNotification`. The observer lives as long as the
    /// process: it is never removed.
    fn wake() {
        let block =
            block2::RcBlock::new(|_: std::ptr::NonNull<objc2_foundation::NSNotification>| {
                super::usable_again(super::Duration::ZERO);
            });
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        // SAFETY: no object filter or queue; the callback captures nothing
        // and touches only atomics and the stream registry.
        #[allow(unsafe_code)] // One process-lifetime observer; rationale above.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(objc2_app_kit::NSWorkspaceDidWakeNotification),
                None,
                None,
                &block,
            )
        };
        std::mem::forget(token);
    }

    /// The app went to the background, or came to the front. The observers
    /// live as long as the process.
    fn activation() {
        type Told = fn(super::Instant);
        #[allow(unsafe_code)] // Constant names AppKit exports.
        let names: [(_, Told); 2] = unsafe {
            [
                (
                    objc2_app_kit::NSApplicationDidResignActiveNotification,
                    super::app_left,
                ),
                (
                    objc2_app_kit::NSApplicationDidBecomeActiveNotification,
                    super::app_returned,
                ),
            ]
        };
        let center = objc2_foundation::NSNotificationCenter::defaultCenter();
        for (name, told) in names {
            let block = block2::RcBlock::new(
                move |_: std::ptr::NonNull<objc2_foundation::NSNotification>| {
                    told(super::Instant::now());
                },
            );
            // SAFETY: no object filter or queue; the callback captures a plain
            // function and touches only atomics and two locks.
            #[allow(unsafe_code)] // Process-lifetime observers; rationale above.
            let token = unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
            };
            std::mem::forget(token);
        }
    }

    /// Network.framework's path monitor, on a private serial queue. Its first
    /// update reports the path as it is at start: only later ones are news.
    fn path() {
        // 0: no update yet; then the last status + 1.
        static LAST: AtomicU32 = AtomicU32::new(0);
        let handler = block2::RcBlock::new(|path: *mut c_void| {
            // SAFETY: the monitor passes a valid path for the call's duration.
            #[allow(unsafe_code)] // Read-only status of the path we were handed.
            let status = unsafe { nw_path_get_status(path) };
            let last = LAST.swap(status.unsigned_abs() + 1, Ordering::AcqRel);
            if last == 0 {
                return;
            }
            if status == SATISFIED {
                super::usable_again(super::SETTLES);
            } else {
                super::changed();
            }
        });
        // SAFETY: the monitor and its queue are created here and kept for the
        // life of the process; the handler block is copied by the monitor.
        #[allow(unsafe_code)] // Network.framework C API; rationale above.
        unsafe {
            let monitor = nw_path_monitor_create();
            if monitor.is_null() {
                return;
            }
            let queue =
                dispatch_queue_create(c"com.tmux-ide.network-watch".as_ptr(), std::ptr::null_mut());
            if queue.is_null() {
                return;
            }
            nw_path_monitor_set_update_handler(monitor, &handler);
            nw_path_monitor_set_queue(monitor, queue);
            nw_path_monitor_start(monitor);
        }
    }
}

/// Tests stand in for a wake, on their own thread only.
#[cfg(test)]
pub(in crate::tmux_snapshot) fn simulate_wake() {
    TEST_EPOCH.with(|epoch| epoch.set(epoch.get() + 1));
}

/// And for a return to the app after a while away.
#[cfg(test)]
pub(in crate::tmux_snapshot) fn simulate_return() {
    TEST_RETURNS.with(|returns| returns.set(returns.get() + 1));
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use herdr_client::tmux_stream::{
        ConnectOptions, IssuedDescriptor, PaneStream, SUBPROTOCOL, ViewerMode,
    };
    use std::{
        net::TcpListener,
        time::{SystemTime, UNIX_EPOCH},
    };

    /// The tests that call the real entries run one at a time: each one's
    /// probe would reach the others' streams, lanes and rounds.
    static SERIAL: Mutex<()> = Mutex::new(());
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        SERIAL.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A stream whose peer accepts and says nothing for 2 s: open, not ready.
    fn open_stream() -> PaneStream {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let peer = listener.accept();
            std::thread::sleep(Duration::from_secs(2));
            drop(peer);
        });
        let expires_at =
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap() + Duration::from_secs(30);
        PaneStream::spawn(ConnectOptions {
            remote_peer: None,
            descriptor: IssuedDescriptor {
                protocol_version: 2,
                web_socket_url: format!("ws://127.0.0.1:{port}/v2/terminal/pane-streams/redeem"),
                subprotocol: SUBPROTOCOL.into(),
                redemption_ticket: format!("ps2_{}", "a".repeat(43)),
                daemon_instance_id: "e01ce8ee-74d8-40d0-9a59-a096050a6ade".into(),
                request_id: "b987f903-e864-43dd-8591-8d0a464ca6e8".into(),
                expires_at: u64::try_from(expires_at.as_millis()).unwrap(),
                panes: vec!["pane.test".into()],
                effective_viewer_mode: ViewerMode::ReadOnly,
            },
            origin: "http://127.0.0.1:4000".into(),
            host_client_id: "native.test".into(),
            upgrade: Default::default(),
        })
        .unwrap()
    }

    /// The two entries the macOS observers call, run for real: a changed
    /// network probes every open stream; a usable one (or a wake) also moves
    /// the epoch a waiting recovery reads. Other tests' streams are probed
    /// too, which costs each one ping.
    #[test]
    fn a_changed_network_probes_and_a_usable_one_also_moves_the_epoch() {
        let _serial = serial();
        let first = open_stream();
        let before = EPOCH.load(Ordering::Acquire);
        assert!(!first.probing());
        changed();
        assert!(first.probing(), "a changed network probed nothing");
        assert_eq!(EPOCH.load(Ordering::Acquire), before, "not usable yet");
        let second = open_stream();
        assert!(!second.probing());
        usable_again(SETTLES);
        assert!(second.probing(), "a usable network probed nothing");
        assert_eq!(
            EPOCH.load(Ordering::Acquire),
            before + 1,
            "the epoch did not move"
        );
    }

    /// Card #876: the same two entries probe every catalog lane (Home, the
    /// sidebar, saved machines), with the pane streams.
    #[test]
    fn a_changed_or_usable_network_probes_the_catalog_lanes_too() {
        let _serial = serial();
        let lane = herdr_client::tmux_daemon::CatalogWatchWorker::detached(1);
        assert!(!lane.probing());
        changed();
        assert!(lane.probing(), "a changed network probed no catalog lane");
        let lane = herdr_client::tmux_daemon::CatalogWatchWorker::detached(1);
        usable_again(SETTLES);
        assert!(lane.probing(), "a usable network probed no catalog lane");
    }

    /// Card #886, review N9: the same two entries probe every saved
    /// machine's SSH route too. A round of route probes starts for each; in
    /// this test process no route exists, so it probes nothing.
    #[test]
    fn a_changed_or_usable_network_probes_the_ssh_routes_too() {
        let _serial = serial();
        let started = herdr_client::tmux_daemon::route_probe_rounds;
        let rounded = |before: u64| {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if started() > before {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            false
        };
        let before = started();
        changed();
        assert!(rounded(before), "a changed network probed no SSH route");
        let before = started();
        usable_again(SETTLES);
        assert!(rounded(before), "a usable network probed no SSH route");
    }

    /// A machine parked under a name of its own; `true` while it stays parked.
    fn parked() -> impl Fn() -> bool {
        use herdr_client::tmux_ssh::{DiscoveryError, Said, TransportError};
        let name = format!("machine-{}.invalid", uuid::Uuid::new_v4().simple());
        let error = DiscoveryError::Authentication(Said::default());
        herdr_client::tmux_daemon::park_machine_fixture(&name, TransportError::Discovery(error));
        move || herdr_client::tmux_daemon::machine_parked(&name)
    }
    /// The owner's rule for a refused sign-in: a wake gives it a new try. The
    /// updates that follow one refusal within seconds don't. (Other tests'
    /// Retry may free the machine too, so only what a wake adds is checked
    /// here; `parked_tests.rs` in the client has the rest.)
    #[test]
    fn a_wake_and_a_return_after_a_minute_allow_a_refused_sign_in_one_try() {
        let _serial = serial();
        let machine = parked();
        usable_again(Duration::ZERO);
        assert!(!machine(), "a wake allowed no try");
        let returns = RETURNS.load(Ordering::Acquire);
        let start = Instant::now();
        let machine = parked();
        app_left(start);
        app_returned(start + AWAY);
        assert!(!machine(), "a return allowed no try");
        assert_eq!(RETURNS.load(Ordering::Acquire), returns + 1);
        // A minute less a moment, and a return without having left.
        app_left(start);
        app_returned(start + AWAY - Duration::from_millis(1));
        app_returned(start + AWAY * 9);
        assert_eq!(RETURNS.load(Ordering::Acquire), returns + 1);
        // Told twice, it left when it was told first.
        app_left(start);
        app_left(start + AWAY);
        app_returned(start + AWAY);
        assert_eq!(RETURNS.load(Ordering::Acquire), returns + 2);
    }
}
