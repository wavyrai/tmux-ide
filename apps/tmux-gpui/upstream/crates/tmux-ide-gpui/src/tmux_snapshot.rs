//! tmux-ide addition: an offline, read-only adapter qualification window.
//! This path never initializes Herdr discovery, settings, updates, or commands.
mod about;
mod agent_indicator;
mod agent_resume;
mod agent_spinner;
mod appearance;
mod browser;
mod browser_direct;
mod browser_native_actions;
mod browser_native_divider;
mod browser_native_editor;
mod browser_native_graphics;
mod browser_native_history;
mod browser_native_input;
mod browser_native_owner;
mod browser_native_preview;
#[cfg(target_os = "macos")]
mod browser_native_surfaces;
mod browser_native_transition;
mod browser_state;
mod browser_tick;
mod browser_toolbar;
mod browser_ui;
mod chat;
mod chrome;
mod composition;
mod connection;
mod controls;
mod copy;
mod cursor_motion;
mod cut;
mod decode;
pub(crate) mod design;
mod developer_mode;
mod diagnostics;
mod direct_projection;
mod display_frame;
mod divider;
mod faded;
mod geometry;
mod glass_ink;
mod hit_regions;
mod home;
mod images_lost_notice;
pub(crate) mod ink;
mod input_gate;
mod kbd;
mod keymap;
mod keys;
mod kitty_graphics;
mod menu_bar;
mod motion;
mod native_quit;
mod navigation;
mod new_pane;
mod new_session;
mod opaque_window;
mod other_machine;
mod pane_actions;
mod pane_cards;
mod pane_choice;
mod pane_chrome;
mod pane_close;
mod pane_move;
mod pane_panel;
mod pane_shortcuts;
mod pane_upload;
mod pending_input;
mod picker;
mod pointer;
mod port_forwards;
mod presence;
mod reader;
mod reconnect_retry;
mod remote_copy;
mod renderer_probe;
mod roster_counts;
mod selection;
mod session_edit;
mod session_history;
mod session_let_go;
mod session_open;
mod session_renaming;
mod session_tabs;
mod shell;
mod status;
mod status_notice;
mod status_presentation;
mod stream;
pub(crate) mod surfaces;
mod terminal_font;
mod terminal_links;
mod terminal_render;
#[cfg(test)]
mod tests;
mod typing_burst;
#[cfg(feature = "visual-capture")]
pub(crate) mod visual_capture;
mod welcome;
mod window_size_notice;
mod workspace_chrome;
mod workspace_fleet_agents;

use crate::terminal_painter::TerminalPainter;
use display_frame::DisplayFrame;
use gpui::{prelude::*, *};
use native_quit::request_native_quit;
use std::{cell::RefCell, ffi::OsString, path::PathBuf, rc::Rc, sync::Arc};

#[derive(Debug, thiserror::Error)]
pub(crate) enum Error {
    #[cfg(unix)]
    #[error("native fleet ownership failed")]
    NativeFleet(#[from] herdr_client::tmux_daemon::FleetRegistryError),
    #[error("native catalog worker failed")]
    NativeCatalog(#[from] herdr_client::tmux_daemon::WorkerError),
    #[error("native SSH owner shutdown failed")]
    NativeOwner(#[from] herdr_client::tmux_daemon::Error),
    #[error("usage: --tmux-snapshot FILE [--validate-only]")]
    Arguments,
    #[error("cannot read snapshot: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid snapshot JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("snapshot exceeds the 8 MiB limit")]
    TooLarge,
    #[error("invalid snapshot: {0}")]
    Invalid(&'static str),
    #[error(
        "the legacy helper route needs a Node.js runtime at {}, which this app does not bundle; \
         it is available only in development bundles assembled with --node",
        .0.display()
    )]
    HelperRuntimeMissing(PathBuf),
}

pub(crate) fn run(args: Vec<OsString>) -> Result<(), Error> {
    let valid_only = args.len() == 2 && args[1] == "--validate-only";
    if args.is_empty() || (args.len() != 1 && !valid_only) {
        return Err(Error::Arguments);
    }
    // Bounded file read happens before starting GPUI, never on its UI thread.
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(PathBuf::from(&args[0]))?
        .take(8 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(Error::TooLarge);
    }
    let frame = Arc::new(decode::frame(&bytes)?);
    let graphics = KittyView::default();
    graphics.placements.replace(kitty_graphics::load_static(
        &bytes,
        frame.width,
        frame.height,
        &graphics.store,
    )?);
    if valid_only {
        println!("Validated tmux snapshot: {}x{}", frame.width, frame.height);
        return Ok(());
    }
    show(Some(frame.into()), None, None, graphics)
}

pub(crate) fn welcome() -> Result<(), Error> {
    show(None, None, None, KittyView::default())
}

pub(crate) fn live() -> Result<(), Error> {
    show(None, Some(stream::start()), None, KittyView::default())
}

pub(crate) fn browse() -> Result<(), Error> {
    let graphics = KittyView::default();
    let bridge = browser::start(graphics.store.clone());
    show(None, None, Some(bridge), graphics)
}

pub(crate) fn browse_native_local() -> Result<(), Error> {
    let record = herdr_client::tmux_daemon::LocalConfigNamespace::capture(None)
        .and_then(|namespace| namespace.daemon_record())
        .ok_or(Error::Invalid("invalid local runtime namespace"))?;
    browse_native(record)
}

pub(crate) fn browse_native(record: PathBuf) -> Result<(), Error> {
    if !record.is_absolute() {
        return Err(Error::Invalid(
            "native daemon record must be an absolute path",
        ));
    }
    picker::plugins::remember_local_record(&record);
    let graphics = KittyView::default();
    let (bridge, owner) = browser::start_local(record, graphics.store.clone())?;
    let result = show_owned(None, None, Some(bridge), graphics, Some(owner.clone()));
    let cleanup = owner.shutdown();
    result?;
    cleanup
}

#[cfg(unix)]
pub(crate) fn browse_native_remote(
    target: &std::ffi::OsStr,
    environment: Option<&std::ffi::OsStr>,
    local_record: Option<PathBuf>,
) -> Result<(), Error> {
    if local_record
        .as_ref()
        .is_some_and(|path| !path.is_absolute())
    {
        return Err(Error::Invalid(
            "local daemon record must be an absolute path",
        ));
    }
    let target = target
        .to_str()
        .ok_or(Error::Invalid("invalid SSH destination"))?;
    let target = herdr_client::tmux_daemon::Route::parse(target)
        .map_err(|_| Error::Invalid("invalid SSH destination"))?;
    let environment = environment
        .map(|value| {
            let value = value
                .to_str()
                .ok_or(Error::Invalid("invalid remote environment identity"))?;
            if value.len() != 36 || uuid::Uuid::parse_str(value).is_err() {
                return Err(Error::Invalid("invalid remote environment identity"));
            }
            Ok(value.to_owned())
        })
        .transpose()?;
    let graphics = KittyView::default();
    let (bridge, owner) =
        browser::start_remote(target, environment, local_record, graphics.store.clone())?;
    let result = show_owned(None, None, Some(bridge), graphics, Some(owner.clone()));
    let cleanup = owner.shutdown();
    result?;
    cleanup
}

pub(crate) fn browse_with_helper(
    node: &std::ffi::OsStr,
    script: &std::ffi::OsStr,
    host: &std::ffi::OsStr,
) -> Result<(), Error> {
    // Paths are supplied by the version-pinned app launcher, never terminal data.
    // Shipped bundles omit Node, so the launcher's path names a missing file there.
    if !std::path::Path::new(node).is_file() {
        return Err(Error::HelperRuntimeMissing(node.into()));
    }
    // Spawn before entering GPUI; the owner retires/reaps only this child off-thread.
    let herdr_client::tmux_broker_process::Broker {
        reader,
        writer,
        owner,
    } = herdr_client::tmux_broker_process::spawn(node, script, host)?;
    let graphics = KittyView::default();
    let bridge = browser::start_io(
        graphics.store.clone(),
        move || std::io::BufReader::new(reader),
        move || writer,
        true,
    );
    let result = show(None, None, Some(bridge), graphics);
    let retired = owner.shutdown();
    result.and(retired.map_err(Error::from))
}

fn show(
    frame: Option<DisplayFrame>,
    mailbox: Option<stream::Mailbox>,
    browser: Option<browser::Bridge>,
    graphics: KittyView,
) -> Result<(), Error> {
    show_owned(frame, mailbox, browser, graphics, None)
}
fn show_owned(
    frame: Option<DisplayFrame>,
    mailbox: Option<stream::Mailbox>,
    browser: Option<browser::Bridge>,
    graphics: KittyView,
    owner: Option<browser::NativeOwner>,
) -> Result<(), Error> {
    let failed = Rc::new(std::cell::Cell::new(false));
    let open_failed = failed.clone();
    // `gpui_platform::application()` also builds a reqwest client for remote
    // images; this window paints only local ones, so it starts without one.
    let application = Application::with_platform(gpui_platform::current_platform(false))
        .with_assets(crate::icons::Icons);
    application.run(move |cx| {
        let closing = Rc::new(std::cell::Cell::new(false));
        let quit_owner = owner.clone();
        let quit_closing = closing.clone();
        cx.on_window_closed(move |cx, _| {
            if cx.windows().is_empty() {
                request_native_quit(quit_owner.clone(), quit_closing.clone(), cx);
            }
        })
        .detach();
        cx.bind_keys([KeyBinding::new("cmd-q", crate::Quit, None)]);
        shell::bind_keys(cx);
        menu_bar::install(cx);
        let action_owner = owner.clone();
        let action_closing = closing.clone();
        cx.on_action(move |_: &crate::Quit, cx| {
            request_native_quit(action_owner.clone(), action_closing.clone(), cx);
        });
        let bounds = Bounds::centered(None, size(px(1000.), px(650.)), cx);
        let result = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                app_id: Some("com.tmux-ide.snapshot-preview".into()),
                ..if browser.is_some() {
                    shell::options()
                } else {
                    WindowOptions {
                        titlebar: Some(TitlebarOptions {
                            title: Some(
                                format!("{} — read-only preview", menu_bar::APP_NAME).into(),
                            ),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }
                }
            },
            |window, cx| {
                let snapshot = cx.new(|cx: &mut Context<SnapshotView>| {
                    let task = mailbox.map(|mailbox| {
                        cx.spawn(async move |entity, cx| {
                            loop {
                                cx.background_executor()
                                    .timer(std::time::Duration::from_millis(16))
                                    .await;
                                let update =
                                    mailbox.try_lock().ok().and_then(|mut slot| slot.take());
                                if let Some(update) = update
                                    && entity
                                        .update(cx, |view, cx| {
                                            if update.is_none() {
                                                eprintln!("tmux-preview: unavailable applied");
                                            }
                                            view.frame = update.map(DisplayFrame::from);
                                            view.refresh_picker(cx);
                                            view.refresh_pane_actions(cx);
                                            view.refresh_new_session();
                                            cx.notify();
                                        })
                                        .is_err()
                                {
                                    break;
                                }
                            }
                        })
                    });
                    let browser_task = browser.as_ref().map(|bridge| {
                        let mailbox = bridge.mailbox.clone();
                        cx.spawn_in(window, async move |entity, cx| {
                            browser_tick::run_browser(entity, mailbox, cx).await
                        })
                    });
                    let activation = cx.observe_window_activation(window, |view, window, cx| {
                        view.activation_changed(window.is_window_active(), cx)
                    });
                    let appearance = cx.observe_window_appearance(window, |view, _, cx| {
                        view.follow_system(cx);
                    });
                    let mut view = SnapshotView {
                        frame,
                        graphics: graphics.clone(),
                        presence: presence::Presence::new(window.is_window_active()),
                        _activation: Some(activation),
                        _appearance: Some(appearance),
                        last_system: None,
                        chrome: Default::default(),
                        last_workspace_session: None,
                        pending_session_open: None,
                        header_controls: Default::default(),
                        painter: Rc::new(RefCell::new(TerminalPainter::default())),
                        _task: task,
                        panels: Default::default(),
                        terminal_canvas: None,
                        _browser_task: browser_task,
                        browsing: browser.is_some(),
                        terminal_focus: cx.focus_handle(),
                        input_interrupted: false,
                        typing: Default::default(),
                        pending_input: None,
                        picker: None,
                        attention: Default::default(),
                        palette: Default::default(),
                        session_history: Default::default(),
                        session_tabs: Default::default(),
                        workspace_fleet_agents: Default::default(),
                        home_filter: None,
                        pane_actions: None,
                        pane_close: None,
                        welcome: Default::default(),
                        guide_page: Default::default(),
                        browser_address: None,
                        about: None,
                        session_edit: None,
                        new_session_queued: None,
                        new_session_asked: Default::default(),
                        renaming: Default::default(),
                        agent_animation: Default::default(),
                        idle_tick: Default::default(),
                        sidebar_view: Default::default(),
                        home_fleet: Default::default(),
                        sidebar_hidden: false,
                        sidebar_keyboard: Default::default(),
                        sidebar_resize: Default::default(),
                        developer_mode: Default::default(),
                        cursor_motion: Default::default(),
                        new_pane: Default::default(),
                        terminal_font: terminal_font::Settings::pending(),
                        resize_gesture: Default::default(),
                        last_resize: None,
                        fit_settle: Default::default(),
                        window_size: Default::default(),
                        images_lost: Default::default(),
                        remote_copy: remote_copy::RemoteCopy::new(owner.clone()),
                        chat: chat::Chats::new(owner.clone()),
                        port_forwards: port_forwards::PortForwards::new(owner.clone()),
                        pane_uploads: pane_upload::PaneUploads::new(owner.clone()),
                        marked: String::new(),
                        marked_selection: None,
                        input_geometry: None,
                        input_cell_width: None,
                        painted_focus: None,
                        painted_layout: None,
                        painted_frame: None,
                        pointer: Default::default(),
                        selection: None,
                        divider: None,
                        wheel: crate::terminal::WheelRemainder::default(),
                        connection: Default::default(),
                        browser_request: 0,
                        browser_state: home::initial_state(),
                        browser_commands: browser.map(|b| b.commands),
                    };
                    view.launch_terminal_fonts(window, cx);
                    view.load_sidebar_width();
                    view.load_developer_mode(cx);
                    view.load_welcome(cx);
                    view.follow_system(cx);
                    // The first wait starts with the window, not with the
                    // worker's first publication (#357 review, item 2).
                    view.observe_connection(cx);
                    view
                });
                agent_spinner::window_root(snapshot, window, cx)
            },
        );
        if let Err(error) = result {
            eprintln!("Could not open snapshot window: {error}");
            open_failed.set(true);
            request_native_quit(owner.clone(), closing.clone(), cx);
        } else {
            cx.activate(true);
        }
    });
    if failed.get() {
        return Err(Error::Invalid("native window could not open"));
    }
    Ok(())
}

/// Rounded width/height followed by precise width/height in thousandths of a pixel.
type CellPixelDimensions = (u32, u32, u32, u32);

/// Kitty graphics owned by one window: the image store (shared with the
/// publication reader) and, for static snapshots, their fixed placements.
#[derive(Clone, Default)]
struct KittyView {
    store: kitty_graphics::Store,
    placements: Rc<RefCell<Vec<kitty_graphics::Placement>>>,
    /// Cell size in device pixels last reported with a resize.
    cell_pixels: Rc<std::cell::Cell<Option<CellPixelDimensions>>>,
}

struct SnapshotView {
    frame: Option<DisplayFrame>,
    /// Kitty graphics images and the static snapshot's placements.
    graphics: KittyView,
    browsing: bool,
    presence: presence::Presence,
    _activation: Option<Subscription>,
    _appearance: Option<Subscription>,
    last_system: Option<appearance::System>,
    chrome: chrome::Chrome,
    last_workspace_session: Option<String>,
    pending_session_open: Option<session_open::Intent>,
    header_controls: pane_chrome::Controls,
    terminal_focus: FocusHandle,
    input_interrupted: bool,
    /// Typing refused only until the burst it belongs to is over.
    typing: typing_burst::Burst,
    pending_input: Option<pending_input::Pending>,
    picker: Option<picker::Picker>,
    attention: picker::attention::Owner,
    palette: picker::palette::Owner,
    session_history: session_history::Owner,
    session_tabs: session_tabs::Owner,
    workspace_fleet_agents: workspace_fleet_agents::Owner,
    home_filter: Option<home::filters::Controls>,
    pane_actions: Option<pane_actions::Menu>,
    /// The close-pane card, while it asks (c1).
    pane_close: Option<pane_close::Card>,
    /// First run and What's new (onboarding A1, A5).
    welcome: welcome::State,
    guide_page: welcome::GuidePage,
    browser_address: Option<browser_toolbar::Address>,
    about: Option<about::About>,
    /// A session's menu, or its name being typed where it stands.
    session_edit: Option<session_edit::SessionEdit>,
    new_session_queued: Option<new_session::Queued>,
    new_session_asked: new_session::Asked,
    renaming: session_renaming::Renaming,
    agent_animation: agent_spinner::Slots,
    idle_tick: browser_tick::IdleTick,
    sidebar_view: browser_ui::sidebar_view::Cache,
    /// Home's session table as its own view, and what it last showed.
    home_fleet: home::fleet_view::Cache,
    sidebar_hidden: bool,
    sidebar_keyboard: browser_ui::SidebarKeyboard,
    sidebar_resize: browser_ui::sidebar::resize::Resize,
    developer_mode: developer_mode::Settings,
    cursor_motion: cursor_motion::Setting,
    new_pane: new_pane::NewPanes,
    terminal_font: terminal_font::Settings,
    resize_gesture: divider::Owner,
    last_resize: Option<(u64, u16, u16)>,
    fit_settle: geometry::FitSettle,
    window_size: window_size_notice::Watch,
    images_lost: images_lost_notice::Watch,
    remote_copy: remote_copy::RemoteCopy,
    /// The window's chats and its chat lane (#895).
    chat: chat::Chats,
    port_forwards: port_forwards::PortForwards,
    /// Screenshot paste and file drop onto a pane (#900).
    pane_uploads: pane_upload::PaneUploads,
    marked: String,
    marked_selection: Option<std::ops::Range<usize>>,
    input_cell_width: Option<f32>,
    painted_focus: Option<pending_input::PaintedFocus>,
    painted_layout: Option<pane_choice::Layout>,
    painted_frame: Option<DisplayFrame>,
    pointer: pointer::Owner,
    selection: Option<selection::Capture>,
    divider: Option<divider::Drag>,
    wheel: crate::terminal::WheelRemainder,
    connection: connection::Watch,
    input_geometry: Option<(Bounds<Pixels>, Bounds<Pixels>)>,
    browser_request: u64,
    browser_state: browser::State,
    browser_commands: Option<std::sync::mpsc::SyncSender<browser::Command>>,
    _browser_task: Option<Task<()>>,
    _task: Option<Task<()>>,
    painter: Rc<RefCell<TerminalPainter>>,
    panels: pane_panel::Panels,
    /// The terminal canvas's own view, made on its first frame.
    terminal_canvas: Option<Entity<terminal_render::TerminalCanvas>>,
}
impl SnapshotView {
    /// The window became active or inactive: drop transient gestures and
    /// queue the presence change.
    fn activation_changed(&mut self, active: bool, cx: &mut Context<Self>) {
        if !active {
            self.cancel_pending_input(cx);
            self.sidebar_keyboard.active = false;
            self.cancel_session_open();
            self.header_controls = Default::default();
            self.cancel_attention();
            self.cancel_palette();
            if self.attention_picker_open() {
                self.picker = None;
            }
            // The mouse-up may go to another window.
            if self.sidebar_resize.dragging() {
                self.release_sidebar_edge(cx);
            }
        }
        self.divider = None;
        self.pane_actions = None;
        self.presence.set_active(active);
        self.clear_selection(cx);
        self.last_resize = None;
        self.fit_settle.clear();
        self.wheel = Default::default();
        self.discard_composition(cx);
        if let Some(sender) = &self.browser_commands {
            self.presence.flush(sender);
        }
        // A minimized window may not draw; a full queue still
        // needs the tick to send the background transition.
        self.idle_tick.nudge();
        cx.notify();
    }
}

impl Render for SnapshotView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.browsing {
            // A render is activity: queued work may follow it (#714).
            self.idle_tick.render_nudge();
            self.refresh_pane_close(cx);
            return self.browser_render(window, cx);
        }
        // The preview windows have no browsing shell to install Bezel's theme,
        // and the terminal reads it before drawing anything (#713).
        let theme = self.theme();
        design::prepare(&theme, false, cx);
        self.terminal_render(window, cx)
    }
}

#[cfg(test)]
mod fit_test_support;

#[cfg(feature = "integration-test")]
pub(crate) mod journey_probe;
#[cfg(feature = "integration-test")]
pub(crate) use remote_copy::probe as remote_copy_probe;

#[cfg(test)]
#[path = "tmux_snapshot/preview_window_tests.rs"]
mod preview_window_tests;
#[cfg(all(test, unix))]
#[path = "tmux_snapshot/route_rule_tests.rs"]
mod route_rule_tests;
#[cfg(all(test, unix))]
#[path = "tmux_snapshot/second_route_tests.rs"]
mod second_route_tests;

#[cfg(test)]
#[path = "tmux_snapshot/reader_frame_time.rs"]
mod reader_frame_time;
