//! Dev-only: uploads one file (#900) the way the app does, for
//! `apps/tmux-gpui/bridge/manual/native-upload-smoke.mjs`. Not run by CI.
//! The machine is a daemon record (`TMUX_IDE_UPLOAD_PROBE_RECORD`) or an SSH
//! target (`TMUX_IDE_UPLOAD_PROBE_TARGET`, with the environment it must prove
//! in `TMUX_IDE_UPLOAD_PROBE_ENVIRONMENT` when set). The file is
//! `TMUX_IDE_UPLOAD_PROBE_FILE`, its extension `TMUX_IDE_UPLOAD_PROBE_EXTENSION`
//! (optional). Prints one JSON line: `uploaded` or `error`.
#![allow(clippy::unwrap_used, clippy::expect_used)]
#[cfg(unix)]
fn main() {
    use herdr_client::{
        tmux_daemon::{CatalogSource, UploadError, upload_bytes},
        tmux_ssh::SshTarget,
    };
    use serde_json::json;
    let var = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let source = match (
        std::env::var_os("TMUX_IDE_UPLOAD_PROBE_RECORD"),
        var("TMUX_IDE_UPLOAD_PROBE_TARGET"),
    ) {
        (Some(record), None) => CatalogSource::Local(record.into()),
        (None, Some(target)) => CatalogSource::remote(
            SshTarget::parse(&target).expect("SSH target"),
            var("TMUX_IDE_UPLOAD_PROBE_ENVIRONMENT"),
        ),
        _ => panic!("set one of TMUX_IDE_UPLOAD_PROBE_RECORD and TMUX_IDE_UPLOAD_PROBE_TARGET"),
    };
    let file = std::env::var_os("TMUX_IDE_UPLOAD_PROBE_FILE").expect("file");
    let bytes = std::fs::read(file).expect("readable file");
    let extension = var("TMUX_IDE_UPLOAD_PROBE_EXTENSION");
    let line = match upload_bytes(&source, &bytes, extension.as_deref()) {
        Ok(uploaded) => json!({"type":"uploaded","id":uploaded.id,"path":uploaded.path,
            "bytes":uploaded.bytes,"mime":uploaded.mime}),
        Err(error) => {
            let kind = match &error {
                UploadError::Unreachable(_) => "unreachable",
                UploadError::Unsupported => "unsupported",
                UploadError::ReadOnly => "read-only",
                UploadError::Empty => "empty",
                UploadError::TooLarge { .. } => "too-large",
                UploadError::Refused(_) => "refused",
                UploadError::Malformed => "malformed",
            };
            json!({"type":"error","kind":kind,"error":format!("{error:?}")})
        }
    };
    println!("{line}");
}

#[cfg(not(unix))]
fn main() {}
