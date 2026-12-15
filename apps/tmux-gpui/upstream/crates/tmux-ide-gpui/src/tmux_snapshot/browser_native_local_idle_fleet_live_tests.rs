#![allow(clippy::unwrap_used)]
//! Card #979, live: the idle-fleet census. The app's real catalog actor on a
//! local scratch daemon with 2 saved machines reached over the owned SSH
//! fixture. Three phases of `TMUX_IDE_TEST_IDLE_SECS` each: Home, one session
//! open, then Home while the harness flips agents and adds and removes
//! sessions. Every daemon request this process counts is logged with its time,
//! and every visible change to the agent rows and the fleet's sessions. The
//! harness (bridge/manual/native-idle-fleet.mjs) owns the daemons, the SSH
//! fixture and the scratch tmux servers, and acts on `IDLE_FLEET_PHASE` lines.
use super::*;
use std::collections::BTreeMap;

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
fn take(bridge: &Bridge) -> Option<State> {
    let taken = bridge.mailbox.lock().unwrap().take();
    taken.map(|state| state.unwrap_or_else(|| panic!("native browser closed")))
}
/// What the user sees of the fleet: agent rows and each machine's sessions.
fn view(s: &State) -> (Vec<String>, Vec<String>) {
    let agents = s.home_agents.as_ref().map_or_else(Vec::new, |r| {
        let mut rows: Vec<String> = r
            .rows
            .iter()
            .map(|row| format!("{}|{}|{}", row.name, row.status.label(), row.available))
            .collect();
        rows.sort();
        rows
    });
    let groups = s.fleet.as_ref().map_or_else(Vec::new, |f| {
        f.groups
            .iter()
            .map(|g| {
                let mut names: Vec<&str> = g.sessions.iter().map(|x| x.name.as_str()).collect();
                names.sort_unstable();
                format!("{}|{}|{}", g.id, g.state.label(), names.join(","))
            })
            .collect()
    });
    (agents, groups)
}
/// Why a machine is not connected, for a timeout's message.
fn diagnostics(s: &State) -> String {
    let groups = s.fleet.as_ref().map_or_else(Vec::new, |f| {
        f.groups
            .iter()
            .map(|g| serde_json::json!([g.id, g.diagnostic]))
            .collect()
    });
    format!(
        "status={} groups={}",
        s.status,
        serde_json::Value::from(groups)
    )
}
/// Every request the process counts, timed when this loop first sees it.
struct Census {
    seen: u64,
    log: Vec<(u64, String)>,
    lost: u64,
}
impl Census {
    fn new() -> Self {
        Self {
            seen: herdr_client::tmux_daemon::requests_sent(),
            log: Vec::new(),
            lost: 0,
        }
    }
    fn poll(&mut self) {
        let now = herdr_client::tmux_daemon::requests_sent();
        if now == self.seen {
            return;
        }
        let paths = herdr_client::tmux_daemon::requests_since(self.seen);
        // The counter keeps the last 64 paths: more since the last poll are lost.
        self.lost += (now - self.seen).saturating_sub(paths.len() as u64);
        let at = epoch_ms();
        self.log.extend(paths.into_iter().map(|p| (at, p)));
        self.seen = now;
    }
    fn since(&self, from: usize) -> serde_json::Value {
        let slice = &self.log[from..];
        let mut by_path: BTreeMap<&str, u64> = BTreeMap::new();
        for (_, path) in slice {
            *by_path.entry(path).or_default() += 1;
        }
        serde_json::json!({
            "total": slice.len(),
            "byPath": by_path,
            "log": slice.iter().map(|(at, p)| serde_json::json!([at, p])).collect::<Vec<_>>(),
        })
    }
}
fn until(
    bridge: &Bridge,
    census: &mut Census,
    last: &mut Option<State>,
    label: &str,
    done: impl Fn(&State) -> bool,
) -> State {
    let started = Instant::now();
    loop {
        census.poll();
        if let Some(s) = take(bridge) {
            *last = Some(s);
        }
        if let Some(s) = last.as_ref().filter(|s| done(s)) {
            return s.clone();
        }
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "timed out at {label}: {:?} {}",
            last.as_ref().map(view),
            last.as_ref().map_or_else(String::new, diagnostics)
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}
/// Watch for `secs`: requests and visible changes, with their times.
fn phase(
    bridge: &Bridge,
    census: &mut Census,
    last: &mut Option<State>,
    name: &str,
    secs: u64,
) -> serde_json::Value {
    // Settle: what the step before set off is not this phase's.
    let settle = Instant::now();
    while settle.elapsed() < Duration::from_secs(10) {
        census.poll();
        if let Some(s) = take(bridge) {
            *last = Some(s);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let from = census.log.len();
    let lost = census.lost;
    let mut shown = last.as_ref().map(view);
    let start = epoch_ms();
    eprintln!("IDLE_FLEET_PHASE {name} START {start}");
    let started = Instant::now();
    let (mut publications, mut changes) = (0u64, Vec::new());
    while started.elapsed() < Duration::from_secs(secs) {
        census.poll();
        if let Some(s) = take(bridge) {
            publications += 1;
            let seen = Some(view(&s));
            if seen != shown {
                let (agents, groups) = seen.clone().unwrap();
                changes.push(
                    serde_json::json!({"at": epoch_ms(), "agents": agents, "groups": groups}),
                );
                shown = seen;
            }
            *last = Some(s);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    census.poll();
    let end = epoch_ms();
    eprintln!("IDLE_FLEET_PHASE {name} END {end}");
    let (agents, groups) = shown.unwrap_or_default();
    serde_json::json!({
        "start": start,
        "end": end,
        "requests": census.since(from),
        "lost": census.lost - lost,
        "publications": publications,
        "changes": changes,
        "shownAtEnd": {"agents": agents, "groups": groups},
    })
}

#[test]
#[ignore = "requires the idle-fleet harness: 3 scratch daemons, 2 over owned SSH"]
fn idle_fleet_request_census() {
    assert_eq!(
        std::env::var("TMUX_IDE_TEST_IDLE_FLEET").as_deref(),
        Ok("owned-fleet")
    );
    let record = std::env::var_os("TMUX_IDE_TEST_DAEMON_RECORD").unwrap();
    let report = std::env::var_os("TMUX_IDE_TEST_IDLE_FLEET_REPORT").unwrap();
    let profiles: Vec<String> = std::env::var("TMUX_IDE_TEST_IDLE_FLEET_PROFILES")
        .unwrap()
        .split(',')
        .map(str::to_owned)
        .collect();
    let sessions: usize = std::env::var("TMUX_IDE_TEST_IDLE_FLEET_SESSIONS")
        .unwrap()
        .parse()
        .unwrap();
    let agents: usize = std::env::var("TMUX_IDE_TEST_IDLE_FLEET_AGENTS")
        .unwrap()
        .parse()
        .unwrap();
    let secs = std::env::var("TMUX_IDE_TEST_IDLE_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(120u64);
    let mut census = Census::new();
    let mut last = None;
    let started = epoch_ms();
    let (bridge, owner) = start(record.into(), Default::default()).unwrap();
    let fleet_ready = |s: &State| {
        s.surface == Surface::Home
            && s.home_phase == HomePhase::Live
            && s.fleet.as_ref().is_some_and(|f| {
                profiles.iter().all(|p| {
                    f.groups
                        .iter()
                        .any(|g| &g.id == p && g.state == fleet::Phase::Ready)
                }) && f.groups.iter().map(|g| g.sessions.len()).sum::<usize>() >= sessions
            })
            && s.home_agents
                .as_ref()
                .is_some_and(|r| r.rows.iter().filter(|r| r.available).count() >= agents)
    };
    until(&bridge, &mut census, &mut last, "fleet ready", fleet_ready);
    let ready = epoch_ms();
    let startup = census.since(0);
    eprintln!("IDLE_FLEET_READY {}", ready - started);
    let home = phase(&bridge, &mut census, &mut last, "home", secs);

    let state = last.clone().unwrap();
    let request = state.request + 1;
    let id = state.sessions[0].id.clone();
    bridge
        .commands
        .send(Command::Session { request, id })
        .unwrap();
    until(&bridge, &mut census, &mut last, "session open", |s| {
        s.request == request && s.surface == Surface::Workspace && s.input_ready
    });
    let session = phase(&bridge, &mut census, &mut last, "session", secs);
    let still = last.as_ref().unwrap();
    assert!(
        still.request == request && still.input_ready,
        "the session dropped while idle"
    );

    let request = request + 1;
    bridge.commands.send(Command::Home { request }).unwrap();
    until(&bridge, &mut census, &mut last, "back to Home", |s| {
        s.request == request && fleet_ready(s)
    });
    let events = phase(&bridge, &mut census, &mut last, "events", secs);
    let out = serde_json::json!({
        "idleSecs": secs,
        "startedAt": started,
        "readyAt": ready,
        "startup": startup,
        "home": home,
        "session": session,
        "events": events,
    });
    std::fs::write(&report, serde_json::to_vec_pretty(&out).unwrap()).unwrap();
    eprintln!("IDLE_FLEET_DONE");
    owner.shutdown().unwrap();
}
