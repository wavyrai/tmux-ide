//! #1156 on a real daemon and tmux server of its own, also a released one.
//! `SMOKE_TEST=live_new_sessions_get_their_names_and_can_be_renamed [SMOKE_CLI=/path/to/a/release/bin/cli.js] node --import tsx apps/tmux-gpui/bridge/manual/native-home-requests-smoke.mjs ABS_GUI_TEST_BINARY`
use super::*;
use crate::tmux_snapshot::{DisplayFrame, browser::RenamePhase};

/// The scratch server's own tmux, never the default one.
fn tmux(args: &[&str]) -> String {
    let socket = std::env::var("TMUX_IDE_TMUX_SOCKET_NAME").unwrap();
    assert!(!socket.is_empty() && socket != "default");
    let output = std::process::Command::new(std::env::var_os("TMUX_IDE_TMUX_BIN").unwrap())
        .args(["-L", &socket])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}");
    String::from_utf8(output.stdout).unwrap()
}
struct Window(Bridge);
impl Window {
    fn send(&self, command: Command) {
        self.0.commands.send(command).unwrap();
    }
    #[track_caller]
    fn until(&self, what: &str, wanted: impl Fn(&State) -> bool) -> State {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut last = String::new();
        loop {
            if let Some(state) = self.0.mailbox.lock().unwrap().take() {
                let state = state.unwrap();
                last = format!("{:?} {}", state.home_phase, state.status);
                if wanted(&state) {
                    return state;
                }
            }
            assert!(Instant::now() < deadline, "never {what}: {last}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    fn home(&self, request: u64) -> State {
        self.send(Command::Home { request });
        self.until("home", |state| {
            state.request == request
                && state.home_phase == HomePhase::Live
                && state.fleet.as_ref().is_some_and(|fleet| {
                    fleet.groups[0]
                        .sessions
                        .iter()
                        .all(|s| s.selection.is_some())
                        && !fleet.groups[0].sessions.is_empty()
                })
        })
    }
    #[track_caller]
    fn rename(&self, id: &str, name: &str) -> RenamePhase {
        self.rename_open(id, name, false)
    }
    #[track_caller]
    fn rename_open(&self, id: &str, name: &str, elsewhere: bool) -> RenamePhase {
        self.send(Command::RenameSession {
            id: id.into(),
            name: name.into(),
            elsewhere,
        });
        let answered = self.until("renamed", |state| {
            (state.session_rename.as_ref())
                .is_some_and(|r| r.id == id && r.name == name && r.phase != RenamePhase::Pending)
        });
        answered.session_rename.unwrap().phase
    }
    fn click(&self, request: u64, token: &str) {
        self.send(Command::CreateSession {
            request,
            from: NewSessionFrom::Server(token.into()),
        });
    }
    /// The open session's name in the window, in tmux, and its folder.
    #[track_caller]
    fn opened(&self, request: u64) -> (String, String, String) {
        let state = self.until("opened", |state| {
            let create = state.create_session.as_ref();
            let failed = create.is_some_and(|c| c.phase == CreatePhase::Failed);
            assert!(!failed, "{:?}", create.and_then(|c| c.error.clone()));
            state.request == request && state.frame.is_some() && state.input_ready
        });
        let open = state.selected_session.as_ref().unwrap();
        let name = &state.sessions.iter().find(|s| &s.id == open).unwrap().label;
        let format = "#{session_name}\t#{pane_current_path}";
        let listed = tmux(&["list-panes", "-a", "-F", format]);
        let (tmux_name, folder) = (listed.lines())
            .filter_map(|line| line.split_once('\t'))
            .find(|(session, _)| {
                (session.strip_prefix(name.as_str())).is_some_and(|rest| rest.len() == 21)
            })
            .unwrap_or_else(|| panic!("{name} is not in {listed}"));
        (name.clone(), tmux_name.into(), folder.into())
    }
}
fn token(state: &State) -> String {
    let group = &state.fleet.as_ref().unwrap().groups[0];
    group.servers[0].selection.clone().unwrap()
}
fn text(frame: &DisplayFrame) -> String {
    match frame {
        DisplayFrame::Native(frame) => (frame.rows.iter())
            .flat_map(|row| row.iter())
            .map(|cell| cell.symbol.as_str())
            .collect(),
        DisplayFrame::Legacy(frame) => (frame.cells.iter())
            .map(|cell| cell.symbol.as_str())
            .collect(),
    }
}
fn sessions() -> usize {
    let names = tmux(&["list-sessions", "-F", "#{session_name}"]);
    names.lines().filter(|name| !name.starts_with('_')).count()
}

#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_new_sessions_get_their_names_and_can_be_renamed() {
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let (bridge, owner) = start(record.clone(), Default::default()).unwrap();
    let window = Window(bridge);
    let before = sessions();
    // From Home, with a double click: a readable name, in the
    // daemon's own folder. That is the home folder for an installed service,
    // and here it is the harness's.
    let home = window.home(1);
    window.click(2, &token(&home));
    window.click(3, &token(&home));
    let (name, _, folder) = window.opened(3);
    assert_eq!(name.split('-').count(), 2, "{name}");
    assert_eq!(sessions(), before + 1);
    eprintln!("from Home: {name}");

    // In a project, from two windows at once: its folder and its name.
    let (bridge, second_owner) = start(record, Default::default()).unwrap();
    let second = Window(bridge);
    let mut tokens = Vec::new();
    for window in [&window, &second] {
        let home = window.home(4);
        let project = &home.fleet.as_ref().unwrap().groups[0].sessions;
        let project = project.iter().find(|s| s.name != name).unwrap();
        window.send(Command::FleetSession {
            request: 5,
            selection: project.selection.clone().unwrap(),
        });
        let open = window.until("project", |s| {
            s.request == 5 && s.frame.is_some() && s.input_ready
        });
        tokens.push(token(&open));
    }
    window.click(6, &tokens[0]);
    second.click(6, &tokens[1]);
    let mut made = [window.opened(6), second.opened(6)];
    made.sort();
    let project = std::path::Path::new(&made[0].2).file_name().unwrap();
    let project = project.to_str().unwrap().to_lowercase();
    assert_eq!(made[0].0, project);
    assert_eq!(made[1].0, format!("{project}-2"));
    assert_eq!(made[0].2, made[1].2);
    assert_ne!(made[0].2, folder);
    assert_eq!(sessions(), before + 3);
    eprintln!("in a project: {} and {}", made[0].0, made[1].0);

    // Renamed while it is open, which is what a person does most. tmux has
    // exactly what was typed, and the terminal goes on.
    let id = |state: &State, name: &str| {
        let rows = &state.fleet.as_ref().unwrap().groups[0].sessions;
        let row = rows.iter().find(|s| s.name == name);
        row.unwrap_or_else(|| panic!("{name} is not listed"))
            .id
            .clone()
    };
    let open = |window: &Window, request: u64, id: &str| {
        let state = window.home(request);
        let rows = &state.fleet.as_ref().unwrap().groups[0].sessions;
        let row = rows.iter().find(|s| s.id == id).unwrap();
        window.send(Command::FleetSession {
            request: request + 1,
            selection: row.selection.clone().unwrap(),
        });
        window.until("open", |s| {
            s.request == request + 1 && s.frame.is_some() && s.input_ready
        });
    };
    let one = id(&window.home(7), &made[0].0);
    // The other window lets go of whichever it had.
    second.home(7);
    open(&window, 8, &one);
    for name in ["Release build", "één naam"] {
        assert_eq!(window.rename(&one, name), RenamePhase::Done);
        let names = tmux(&["list-sessions", "-F", "#{session_name}"]);
        assert!(names.lines().any(|line| line == name), "{names}");
        window.until("back in the session", |state| {
            state.surface == Surface::Workspace && state.input_ready
        });
        let marker = format!("still-here-{}", name.len());
        tmux(&["send-keys", "-t", &format!("={name}:"), &marker]);
        window.until("the terminal after the rename", |state| {
            state.surface == Surface::Workspace
                && state.input_ready
                && state
                    .frame
                    .as_ref()
                    .is_some_and(|frame| text(frame).contains(&marker))
        });
    }
    // Both windows have it open, and either can rename it: both let go, and
    // both come back. (2.9.33 ended itself when a window had renamed a session
    // it had open and went Home, and kept the other name for its last viewer.)
    open(&second, 10, &one);
    for (by, name) in [(&window, "Two eyes"), (&second, "Four eyes")] {
        assert_eq!(by.rename(&one, name), RenamePhase::Done);
        for window in [&window, &second] {
            window.until("back in the session", |state| {
                assert!(!state.open_elsewhere);
                state.reconnect_attempt.is_none() && state.frame.is_some()
            });
        }
    }
    // From Home, closed.
    let home = window.home(14);
    let other = id(&home, &made[1].0);
    assert_eq!(window.rename(&other, "Second"), RenamePhase::Done);
    let home = window.home(15);
    assert_eq!(id(&home, "Second"), other, "the next list has the old name");
    assert_eq!(id(&home, "Four eyes"), one);
    second.home(14);
    assert_eq!(sessions(), before + 3);

    // "New session" while the open session's name is being typed: the name is
    // saved, and the new one still starts in that session's folder.
    open(&window, 16, &one);
    let state = window.until("the list", |state| state.fleet.is_some());
    window.send(Command::RenameSession {
        id: one.clone(),
        name: "Saved first".into(),
        elsewhere: false,
    });
    window.click(18, &token(&state));
    let (beside, _, there) = window.opened(18);
    let names = tmux(&["list-sessions", "-F", "#{session_name}"]);
    assert!(names.lines().any(|line| line == "Saved first"), "{names}");
    assert_eq!(there, made[0].2);
    assert!(beside.starts_with(&format!("{project}-")), "{beside}");
    assert_eq!(sessions(), before + 4);
    eprintln!("while renaming: {beside}");

    // The pane's folder is deleted: a readable name, as from Home.
    let gone = std::env::temp_dir().join(format!("tmux-ide-gone-{}", std::process::id()));
    std::fs::create_dir(&gone).unwrap();
    let home = window.home(19);
    let rows = &home.fleet.as_ref().unwrap().groups[0].sessions;
    let row = rows.iter().find(|s| s.name == beside).unwrap();
    window.send(Command::FleetSession {
        request: 20,
        selection: row.selection.clone().unwrap(),
    });
    let state = window.until("open", |s| {
        s.request == 20 && s.frame.is_some() && s.input_ready && s.fleet.is_some()
    });
    let folders = || {
        tmux(&[
            "list-panes",
            "-a",
            "-F",
            "#{session_name} #{pane_current_path}",
        ])
    };
    let pane = (tmux(&["list-panes", "-a", "-F", "#{session_name}"]).lines())
        .find(|name| {
            name.strip_prefix(beside.as_str())
                .is_some_and(|rest| rest.len() == 21)
        })
        .map(|name| format!("={name}:"))
        .unwrap();
    let cd = format!("cd '{}'", gone.display());
    tmux(&["send-keys", "-t", &pane, &cd, "Enter"]);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !folders().contains("tmux-ide-gone-") {
        assert!(Instant::now() < deadline, "{}", folders());
        std::thread::sleep(Duration::from_millis(50));
    }
    std::fs::remove_dir(&gone).unwrap();
    window.click(21, &token(&state));
    let (name, _, there) = window.opened(21);
    let state = window.until("the notice", |state| state.session_notice.is_some());
    let notice = state.session_notice.unwrap();
    assert_eq!(notice.request, 21);
    assert!(notice.text.contains("tmux-ide-gone-"), "{}", notice.text);
    assert_eq!((name.split('-').count(), there), (2, folder), "{name}");
    eprintln!("from a folder that is gone: {name}");
    second_owner.shutdown().unwrap();
    owner.shutdown().unwrap();
}
/// #1256: tmux stops right after it made the session, so the daemon answers
/// with an error. The app makes no second one: not in the home folder by
/// itself, and not by "Try again", before or after tmux goes on. Also with a
/// released daemon (`SMOKE_CLI`).
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_an_error_after_the_session_was_made_leads_to_no_second_one() {
    /// tmux goes on when the test ends, also when it fails.
    struct Frozen(String);
    impl Drop for Frozen {
        fn drop(&mut self) {
            signal("-CONT", &self.0);
        }
    }
    fn signal(which: &str, pid: &str) {
        let done = std::process::Command::new("/bin/kill")
            .args([which, pid])
            .status();
        assert!(done.unwrap().success());
    }
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let pid = tmux(&["display-message", "-p", "#{pid}"]).trim().to_owned();
    assert!(pid.parse::<u32>().unwrap() > 1);
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let window = Window(bridge);
    // In a project, so that the request has a folder.
    let home = window.home(1);
    let project = &home.fleet.as_ref().unwrap().groups[0].sessions[0];
    window.send(Command::FleetSession {
        request: 2,
        selection: project.selection.clone().unwrap(),
    });
    let open = window.until("project", |s| {
        s.request == 2 && s.frame.is_some() && s.input_ready && s.fleet.is_some()
    });
    let before = sessions();
    let stop = format!("run-shell '/bin/kill -STOP {pid}'");
    tmux(&["set-hook", "-g", "after-new-session", &stop]);
    let frozen = Frozen(pid.clone());
    window.click(3, &token(&open));
    let failed = |state: &State| {
        (state.create_session.as_ref()).is_some_and(|c| c.phase == CreatePhase::Failed)
    };
    let state = window.until("the error", |s| s.request == 3 && failed(s));
    let why = state.create_session.unwrap().error.unwrap();
    eprintln!("tmux stopped: {why}");
    assert!(
        why.contains("created") && !why.starts_with("Couldn't"),
        "{why}"
    );
    window.send(Command::CreateSession {
        request: 4,
        from: NewSessionFrom::Again,
    });
    let state = window.until("the second error", |s| s.request == 4 && failed(s));
    eprintln!(
        "still stopped: {}",
        state.create_session.unwrap().error.unwrap()
    );
    drop(frozen);
    tmux(&["set-hook", "-gu", "after-new-session"]);
    assert_eq!(sessions(), before + 1);
    window.send(Command::CreateSession {
        request: 5,
        from: NewSessionFrom::Again,
    });
    // It opens the session, or the list has it by now and nothing is asked.
    window.until("the session", |s| {
        let listed = (s.fleet.as_ref()).is_some_and(|f| f.groups[0].sessions.len() == before + 1);
        s.request == 5 && ((s.frame.is_some() && s.input_ready) || (listed && !failed(s)))
    });
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(sessions(), before + 1);
    owner.shutdown().unwrap();
}
/// Every name the field takes is in tmux as typed and opens again after Home;
/// a session with any other name says so and Home goes on. And a folder with
/// a name in another script is still the folder.
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_names_that_are_taken_open_and_the_others_say_so() {
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let window = Window(bridge);
    let home = window.home(1);
    window.click(2, &token(&home));
    let (first, tmux_name, _) = window.opened(2);
    let id = (tmux(&["list-sessions", "-F", "#{session_id} #{session_name}"]).lines())
        .filter_map(|line| line.split_once(' '))
        .find(|(_, name)| *name == tmux_name)
        .map(|(id, _)| id.to_owned())
        .unwrap();
    let key = |state: &State, name: &str| {
        let rows = &state.fleet.as_ref().unwrap().groups[0].sessions;
        let row = rows.iter().find(|s| s.name == name);
        let row = row.unwrap_or_else(|| panic!("{name} is not listed"));
        (row.id.clone(), row.selection.clone().unwrap())
    };
    let one = key(&window.home(3), &first).0;
    let mut request = 4;
    for name in [
        "a=b",
        "+x",
        "!x",
        "{x}",
        "*",
        "x*",
        "[ab]",
        "x?",
        "a;",
        "a,b",
        "a|b",
        "'",
        "a/b",
        "#x",
        "#{x}",
        "a  b",
        "a@b",
        "a%b",
        "a~b",
        "проект",
        "🚀",
        "^",
        "!",
        "7",
        "x",
    ] {
        assert_eq!(window.rename(&one, name), RenamePhase::Done, "{name}");
        let names = tmux(&["list-sessions", "-F", "#{session_name}"]);
        assert!(names.lines().any(|line| line == name), "{name}: {names}");
        let selection = key(&window.home(request), name).1;
        window.send(Command::FleetSession {
            request: request + 1,
            selection,
        });
        window.until(name, |s| {
            assert_eq!(s.home_notice, None);
            s.request == request + 1 && s.frame.is_some() && s.input_ready
        });
        request += 2;
    }
    window.home(request);
    for name in ["=y", "@x", "%x", "~x", "$x", "$", "a$b", "x$", "a\"b"] {
        let refused = window.rename(&one, name);
        assert!(matches!(refused, RenamePhase::Failed(_)), "{name}");
        tmux(&["rename-session", "-t", &id, name]);
        request += 1;
        let selection = key(&window.home(request), name).1;
        request += 1;
        window.send(Command::FleetSession { request, selection });
        let state = window.until(name, |s| s.request == request && s.home_notice.is_some());
        let notice = state.home_notice.unwrap();
        assert!(notice.contains(name), "{notice}");
        request += 1;
    }
    // Its folder has a name that gives the session none.
    tmux(&["rename-session", "-t", &id, "x"]);
    let folder = std::env::temp_dir().join(format!("проект-{}", std::process::id()));
    std::fs::create_dir(&folder).unwrap();
    let cd = format!("cd '{}'", folder.display());
    tmux(&["send-keys", "-t", &format!("{id}:"), &cd, "Enter"]);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !tmux(&["list-panes", "-a", "-F", "#{pane_current_path}"]).contains("проект-") {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(50));
    }
    let selection = key(&window.home(request), "x").1;
    window.send(Command::FleetSession {
        request: request + 1,
        selection,
    });
    let state = window.until("open", |s| {
        s.request == request + 1 && s.frame.is_some() && s.input_ready && s.fleet.is_some()
    });
    window.click(request + 2, &token(&state));
    let (name, _, there) = window.opened(request + 2);
    assert!(there.contains("проект-"), "{there}");
    assert_eq!(name.split('-').count(), 2, "{name}");
    eprintln!("in a folder without a name: {name}");
    std::fs::remove_dir(&folder).unwrap();
    owner.shutdown().unwrap();
}
/// The app on another device, in its own process: it has the session "shared"
/// open and types in it, and is back in it after each rename.
#[test]
#[ignore = "started by live_a_session_is_renamed_while_another_app_types_in_it"]
fn live_another_app_has_it_open() {
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let steps = PathBuf::from(std::env::var_os("OTHER_APP_STEPS").unwrap());
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let window = Window(bridge);
    let home = window.home(1);
    let rows = &home.fleet.as_ref().unwrap().groups[0].sessions;
    let row = rows.iter().find(|s| s.name == "shared").unwrap();
    window.send(Command::FleetSession {
        request: 2,
        selection: row.selection.clone().unwrap(),
    });
    window.until("open", |s| {
        s.request == 2 && s.frame.is_some() && s.input_ready
    });
    std::fs::write(steps.join("open"), "").unwrap();
    for name in std::env::var("OTHER_APP_NAMES")
        .unwrap()
        .split_terminator(',')
    {
        window.until(name, |state| {
            state.reconnect_attempt.is_none()
                && state
                    .frame
                    .as_ref()
                    .is_some_and(|frame| text(frame).contains(&format!("marker-{name}")))
        });
        std::fs::write(steps.join(name), "").unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while !steps.join("done").exists() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(20));
    }
    owner.shutdown().unwrap();
}
/// A daemon that can, renames it, and both apps come back. A released one
/// can't: the window says so and keeps its stream.
#[test]
#[ignore = "requires an owned scratch daemon and tmux server"]
fn live_a_session_is_renamed_while_another_app_types_in_it() {
    let record = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap());
    let released = std::env::var_os("SMOKE_CLI").is_some_and(|cli| !cli.is_empty());
    let (bridge, owner) = start(record, Default::default()).unwrap();
    let window = Window(bridge);
    let home = window.home(1);
    window.click(2, &token(&home));
    let (first, _, _) = window.opened(2);
    let rows = |state: &State| state.fleet.as_ref().unwrap().groups[0].sessions.clone();
    let home = rows(&window.home(3));
    let id = home.iter().find(|s| s.name == first).unwrap().id.clone();
    assert_eq!(window.rename(&id, "shared"), RenamePhase::Done);

    let steps = std::env::temp_dir().join(format!("tmux-ide-steps-{}", std::process::id()));
    std::fs::create_dir(&steps).unwrap();
    let names = ["home", "open"];
    let own = std::any::type_name_of_val(&live_another_app_has_it_open);
    let mut other = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            own.split_once("::").unwrap().1,
            "--exact",
            "--ignored",
            "--nocapture",
        ])
        .env("OTHER_APP_STEPS", &steps)
        .env(
            "OTHER_APP_NAMES",
            if released {
                String::new()
            } else {
                names.map(|n| format!("by-{n}")).join(",")
            },
        )
        .spawn()
        .unwrap();
    let reached = |step: &str| {
        let deadline = Instant::now() + Duration::from_secs(40);
        while !steps.join(step).exists() {
            assert!(Instant::now() < deadline, "the other app never: {step}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    reached("open");
    let elsewhere =
        || RenamePhase::Failed(crate::tmux_snapshot::session_edit::OPEN_ELSEWHERE.into());
    let marked = |name: &str| {
        let marker = format!("marker-{name}");
        tmux(&["send-keys", "-t", &format!("={name}:"), &marker]);
        reached(name);
    };
    // From Home, where nobody knows that it is open.
    let answer = window.rename(&id, "by-home");
    if released {
        assert_eq!(answer, elsewhere());
    } else {
        assert_eq!(answer, RenamePhase::Done);
        marked("by-home");
    }
    // And from a window that has it open.
    let row = rows(&window.home(4))
        .into_iter()
        .find(|s| s.id == id)
        .unwrap();
    window.send(Command::FleetSession {
        request: 5,
        selection: row.selection.unwrap(),
    });
    window.until("open elsewhere", |s| {
        s.request == 5 && s.frame.is_some() && s.open_elsewhere
    });
    let answer = window.rename_open(&id, "by-open", true);
    if released {
        assert_eq!(answer, elsewhere());
        std::thread::sleep(Duration::from_millis(300));
        window.send(Command::RenameSession {
            id: "nothing".into(),
            name: "x".into(),
            elsewhere: false,
        });
        let state = window.until("the next answer", |s| {
            s.session_rename.as_ref().is_some_and(|r| r.id == "nothing")
        });
        assert!(state.reconnect_attempt.is_none() && state.frame.is_some());
    } else {
        assert_eq!(answer, RenamePhase::Done);
        window.until("back", |s| {
            s.reconnect_attempt.is_none() && s.frame.is_some() && s.open_elsewhere
        });
        marked("by-open");
    }
    std::fs::write(steps.join("done"), "").unwrap();
    assert!(other.wait().unwrap().success());
    for step in ["open", "by-home", "by-open", "done"] {
        std::fs::remove_file(steps.join(step)).ok();
    }
    std::fs::remove_dir(&steps).unwrap();
    owner.shutdown().unwrap();
}
