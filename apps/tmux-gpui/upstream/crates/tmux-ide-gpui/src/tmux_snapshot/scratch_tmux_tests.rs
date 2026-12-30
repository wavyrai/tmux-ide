//! The tmux server of a harness, for the live tests that are run by hand.
use std::path::{Path, PathBuf};

/// Where a path leads: the part that exists with its links followed.
fn leads_to(path: &Path) -> PathBuf {
    path.canonicalize()
        .unwrap_or_else(|_| match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => leads_to(parent).join(name),
            _ => path.into(),
        })
}
/// `/tmp/tmux-<user id>/` is the user's: their own server is there.
fn private(socket: &Path) -> bool {
    socket.is_absolute()
        && [socket.to_path_buf(), leads_to(socket)].iter().all(|path| {
            let text = path.to_string_lossy();
            let below = text.strip_prefix("/private").unwrap_or(&text);
            !below
                .strip_prefix("/tmp/tmux-")
                .is_some_and(|rest| rest.starts_with(|first: char| first.is_ascii_digit()))
        })
}
/// Runs tmux on the harness's own server, never on the user's.
#[track_caller]
pub(in super::super) fn run(args: &[&str]) -> String {
    let socket = PathBuf::from(std::env::var_os("TMUX_IDE_TEST_TMUX_SOCKET").unwrap());
    assert!(private(&socket), "{socket:?} is not a private socket");
    let output = std::process::Command::new(std::env::var_os("TMUX_IDE_TMUX_BIN").unwrap())
        .arg("-S")
        .arg(&socket)
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}");
    String::from_utf8(output.stdout).unwrap()
}
#[test]
fn the_folder_of_the_users_own_tmux_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let link = root.path().join("link");
    std::os::unix::fs::symlink("/tmp/tmux-4294967/", &link).unwrap();
    std::os::unix::fs::symlink("/tmp", root.path().join("tmp")).unwrap();
    for socket in [
        "/tmp/tmux-501/default",
        "/private/tmp/tmux-501/zz-own",
        "t.sock",
        "",
    ] {
        assert!(!private(Path::new(socket)), "{socket}");
    }
    assert!(!private(&root.path().join("tmp/tmux-4294967/s")));
    assert!(private(&root.path().join("s")));
    assert!(private(Path::new("/tmp/tmi-e2e-home-requests-a1/t.sock")));
    assert!(private(Path::new("/tmp/tmux-ide-test-a1/s")));
}
