#![allow(clippy::unwrap_used)]
use super::*;
fn shell(script: &str) -> Command {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", script]);
    command
}
fn wait_exit(tunnel: &Tunnel) -> TunnelError {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Err(error) = tunnel.check() {
            return error;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(5));
    }
}
#[test]
fn failures_are_classified_without_remote_diagnostics() {
    for (script, host_key) in [
        (
            "printf 'Host key verification failed secret' >&2; exit 255",
            true,
        ),
        (
            "printf 'Permission denied (publickey). secret' >&2; exit 255",
            false,
        ),
    ] {
        let tunnel = Tunnel::spawn_command(shell(script), 1234).unwrap();
        let error = wait_exit(&tunnel);
        if host_key {
            assert!(matches!(error, TunnelError::HostKey(_)));
        } else {
            assert!(matches!(error, TunnelError::Authentication(_)));
        }
        assert!(!format!("{error:?}").contains("secret"));
        tunnel.shutdown().unwrap();
    }
}
#[test]
fn retirement_is_immediate_and_busy_stderr_cannot_block_cleanup() {
    let tunnel = Tunnel::spawn_command(
        shell("trap '' TERM; while :; do printf ignored >&2; done"),
        1234,
    )
    .unwrap();
    let start = Instant::now();
    tunnel.retire();
    assert!(matches!(tunnel.check(), Err(TunnelError::Retired)));
    assert!(start.elapsed() < Duration::from_millis(100));
    tunnel.shutdown().unwrap();
    assert!(start.elapsed() < Duration::from_secs(3));
}
#[test]
fn dropping_guard_disconnects_worker_and_reaps_child() {
    let tunnel = Tunnel::spawn_command(shell("exec /bin/sleep 60"), 1234).unwrap();
    let Tunnel { stop, worker, .. } = tunnel;
    drop(stop);
    worker.join().unwrap();
}

/// Children of `pid`, by `pgrep -P` (read-only).
fn children(pid: u32) -> Vec<u32> {
    let out = Command::new("/usr/bin/pgrep")
        .args(["-P", &pid.to_string()])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .filter_map(|p| p.parse().ok())
        .collect()
}
fn alive(pid: u32) -> bool {
    rustix::process::test_kill_process(rustix::process::Pid::from_raw(pid as i32).unwrap()).is_ok()
}
fn gone_within(pid: u32, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if !alive(pid) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}
/// A process this test started, killed and reaped however the test ends, so a
/// failing case leaves nothing behind (and holds no pipe of the test runner).
struct Reaped(Child);
impl Drop for Reaped {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
/// A forward pid found under a guard this test started; killed if still there.
struct Forward(u32);
impl Drop for Forward {
    fn drop(&mut self) {
        if alive(self.0) {
            let pid = rustix::process::Pid::from_raw(self.0 as i32).unwrap();
            let _ = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
        }
    }
}
/// The forward (`sleep` stands in for ssh) under the guard, with its lifeline
/// held by a separate process that plays the app.
fn guarded_under(forward: &str) -> (Reaped, Reaped, Forward) {
    let (reader, writer) = io::pipe().unwrap();
    // The app's writer goes to the holder; this test keeps no copy.
    let holder = Reaped(
        Command::new("/bin/sleep")
            .arg("600")
            .stdin(Stdio::null())
            .stdout(Stdio::from(writer))
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let guard = Reaped(
        guarded(&shell(forward))
            .stdin(Stdio::from(reader))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(3);
    let forward = loop {
        if let Some(pid) = children(guard.0.id()).into_iter().find(|pid| {
            // The watcher is a subshell; the forward is the `sh -c` we passed.
            let out = Command::new("/bin/ps")
                .args(["-o", "command=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            let command = String::from_utf8_lossy(&out.stdout);
            command.contains("sleep 60") || command.contains("trap")
        }) {
            break pid;
        }
        assert!(Instant::now() < deadline, "no forward under the guard");
        thread::sleep(Duration::from_millis(20));
    };
    (holder, guard, Forward(forward))
}

/// 16 Nov: three forwards outlived the app by two weeks. When the app dies in
/// any way (here: SIGKILL of the process that holds the lifeline), its forward
/// ends with it.
#[test]
fn a_forward_ends_when_the_app_that_started_it_dies() {
    let (mut holder, mut guard, forward) = guarded_under("exec /bin/sleep 60");
    assert!(alive(forward.0));
    holder.0.kill().unwrap();
    holder.0.wait().unwrap();
    assert!(
        gone_within(forward.0, Duration::from_secs(3)),
        "the forward outlived the app"
    );
    let deadline = Instant::now() + Duration::from_secs(3);
    while guard.0.try_wait().unwrap().is_none() {
        assert!(
            Instant::now() < deadline,
            "the guard shell outlived the app"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

/// A forward that ignores TERM is killed a second later.
#[test]
fn a_forward_that_ignores_term_is_killed_after_the_app_dies() {
    let (mut holder, _guard, forward) = guarded_under("trap '' TERM; exec /bin/sleep 60");
    holder.0.kill().unwrap();
    holder.0.wait().unwrap();
    assert!(gone_within(forward.0, Duration::from_secs(4)));
}

/// Retiring and dropping a tunnel (the app's own clean path) also ends the
/// forward, and nothing is left under the guard.
#[test]
fn shutting_a_tunnel_down_ends_its_forward() {
    // 59, not 60: `RemoteTransport::fixture` forwards are `sleep 60` under
    // the same guard, and tests that run alongside must not be found here.
    let tunnel = Tunnel::spawn_command(shell("exec /bin/sleep 59"), 1234).unwrap();
    let forward = {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let pids = Command::new("/usr/bin/pgrep")
                .args(["-f", "^/bin/sleep 59$"])
                .output()
                .unwrap();
            let mut found: Vec<u32> = String::from_utf8_lossy(&pids.stdout)
                .split_whitespace()
                .filter_map(|p| p.parse().ok())
                .collect();
            found.retain(|pid| {
                let parent = Command::new("/bin/ps")
                    .args(["-o", "ppid=", "-p", &pid.to_string()])
                    .output()
                    .unwrap();
                let parent: u32 = String::from_utf8_lossy(&parent.stdout)
                    .trim()
                    .parse()
                    .unwrap_or(0);
                let command = Command::new("/bin/ps")
                    .args(["-o", "command=", "-p", &parent.to_string()])
                    .output()
                    .unwrap();
                String::from_utf8_lossy(&command.stdout).contains(GUARD_NAME)
            });
            if let Some(pid) = found.first() {
                break *pid;
            }
            assert!(Instant::now() < deadline, "the forward did not start");
            thread::sleep(Duration::from_millis(20));
        }
    };
    tunnel.shutdown().unwrap();
    assert!(gone_within(forward, Duration::from_secs(3)));
}

/// The forward's exit and its stderr still reach the tunnel through the guard.
#[test]
fn the_guard_passes_on_the_forwards_exit_and_stderr() {
    let tunnel = Tunnel::spawn_command(
        shell("printf 'Host key verification failed' >&2; exit 255"),
        1234,
    )
    .unwrap();
    assert!(matches!(wait_exit(&tunnel), TunnelError::HostKey(_)));
    tunnel.shutdown().unwrap();
}

/// The forward gets TERM first (ssh can close its channels), KILL only if it
/// is still there a second later. Review of 18c558c5, mutant G7.
#[test]
fn a_forward_is_sent_term_before_kill() {
    let dir = std::env::temp_dir().join(format!("tmux-ide-guard-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (marker, ready) = (dir.join("term"), dir.join("ready"));
    let _ = std::fs::remove_file(&marker);
    let _ = std::fs::remove_file(&ready);
    // The ready file is written after the trap is in place (review of
    // dc0cbf7c: the command line alone shows only that the shell started).
    let script = format!(
        "trap 'echo term > \"{}\"; exit 0' TERM; : > \"{}\"; while :; do /bin/sleep 0.05; done",
        marker.display(),
        ready.display()
    );
    let (mut holder, _guard, forward) = guarded_under(&script);
    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready.exists() {
        assert!(Instant::now() < deadline, "the forward never got ready");
        thread::sleep(Duration::from_millis(10));
    }
    holder.0.kill().unwrap();
    holder.0.wait().unwrap();
    assert!(gone_within(forward.0, Duration::from_secs(3)));
    assert!(marker.exists(), "the forward was not sent TERM");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The guard shell's own job messages never reach the stderr the tunnel
/// classifies: only what the forward wrote.
#[test]
fn only_the_forwards_stderr_reaches_the_tunnel() {
    let mut guard = Reaped(
        guarded(&shell(
            "printf 'Permission denied (publickey).' >&2; kill -KILL $$",
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap(),
    );
    let mut stderr = String::new();
    guard
        .0
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert_eq!(stderr, "Permission denied (publickey).");
}

/// On a clean shutdown the guard shell outlives its forward and reaps it, so
/// the forward is never an orphan whose pid the watcher's late KILL could
/// reach after reuse (review of 18c558c5, item 2).
#[test]
fn a_shut_down_forward_is_reaped_by_its_guard_not_orphaned() {
    let tunnel = Tunnel::spawn_command(
        shell("trap '/bin/sleep 0.3; exit 0' TERM; while :; do /bin/sleep 0.05; done"),
        1234,
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let forward = loop {
        let out = Command::new("/usr/bin/pgrep")
            .args(["-f", "trap '/bin/sleep 0.3"])
            .output()
            .unwrap();
        let found: Vec<u32> = String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .filter_map(|p| p.parse().ok())
            .filter(|pid: &u32| {
                let parent = Command::new("/bin/ps")
                    .args(["-o", "ppid=", "-p", &pid.to_string()])
                    .output()
                    .unwrap();
                let parent = String::from_utf8_lossy(&parent.stdout).trim().to_owned();
                let command = Command::new("/bin/ps")
                    .args(["-o", "command=", "-p", &parent])
                    .output()
                    .unwrap();
                String::from_utf8_lossy(&command.stdout).contains(GUARD_NAME)
            })
            .collect();
        if let Some(pid) = found.first() {
            break Forward(*pid);
        }
        assert!(Instant::now() < deadline, "the forward did not start");
        thread::sleep(Duration::from_millis(20));
    };
    let stopping = thread::spawn(move || tunnel.shutdown());
    let mut orphaned = false;
    while alive(forward.0) {
        let parent = Command::new("/bin/ps")
            .args(["-o", "ppid=", "-p", &forward.0.to_string()])
            .output()
            .unwrap();
        orphaned |= String::from_utf8_lossy(&parent.stdout).trim() == "1";
        thread::sleep(Duration::from_millis(10));
    }
    stopping.join().unwrap().unwrap();
    assert!(!orphaned, "the forward was orphaned before it ended");
}
