//! Uploads (#900): a pasted screenshot or a dropped file goes to the machine's
//! daemon, which stores it under its own state home and answers with the path.
//! The app pastes that path into a terminal, so the answer is checked strictly:
//! a path with a control character never reaches the caller.
use super::{CatalogSource, Error};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

const CAPABILITY_PATH: &str = "api/v2/capabilities?uploads=1";
const UPLOAD_PATH: &str = "api/v2/uploads";
const OFFERED_PATH: &str = "/api/v2/uploads";
const VERSION: u64 = 1;
const EXTENSION_HEADER: &str = "X-Tmux-Ide-Upload-Extension";
const MAX_PATH_BYTES: usize = 4096;
const PLAIN_FILE: &str = "application/octet-stream";
const TYPES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    PLAIN_FILE,
];

/// The most the app uploads at once, whatever a daemon offers.
pub const MAX_UPLOAD_BYTES: usize = 32 << 20;

/// What the daemon stored: `path` is absolute on that machine and its file
/// name is `<id>.<extension>`, `id` the bytes' lowercase hex SHA-256.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Uploaded {
    pub id: String,
    pub path: String,
    pub bytes: u64,
    pub mime: String,
}

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("the machine can't be reached")]
    Unreachable(#[from] Error),
    #[error("this machine's daemon doesn't take uploads")]
    Unsupported,
    #[error("this Mac may look at that machine, not change it")]
    ReadOnly,
    #[error("there is nothing to upload")]
    Empty,
    #[error("{bytes} bytes is more than the {max} bytes the machine takes")]
    TooLarge { bytes: u64, max: u64 },
    #[error("the machine refused the upload (HTTP {0})")]
    Refused(u16),
    #[error("the machine's answer to the upload is not valid")]
    Malformed,
}

/// Uploads `bytes` to the daemon `source` reaches. `extension` (lowercase,
/// `[a-z0-9]{1,16}`, else left out) names a file the daemon doesn't see as an
/// image. Blocks for up to the upload timeout: call it on a background
/// executor, never the UI thread.
pub fn upload_bytes(
    source: &CatalogSource,
    bytes: &[u8],
    extension: Option<&str>,
) -> Result<Uploaded, UploadError> {
    if !source.may_change() {
        return Err(UploadError::ReadOnly);
    }
    let size = bytes.len() as u64;
    if bytes.is_empty() {
        return Err(UploadError::Empty);
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(too_large(size, MAX_UPLOAD_BYTES as u64));
    }
    let owner = source.discover(&Arc::new(AtomicBool::new(false)))?;
    let max = offered_max(&owner.post_resource(CAPABILITY_PATH, b"{}")?)
        .ok_or(UploadError::Unsupported)?;
    if size > max {
        return Err(too_large(size, max));
    }
    let mut headers = vec![("Content-Type", "application/octet-stream")];
    if let Some(extension) = extension.filter(|e| valid_extension(e)) {
        headers.push((EXTENSION_HEADER, extension));
    }
    let answer = owner
        .post_resource_with_options(UPLOAD_PATH, bytes, &headers, upload_timeout(bytes.len()))
        .map_err(|error| match error {
            Error::RequestStatus(413) => too_large(size, max),
            Error::RequestStatus(status) => UploadError::Refused(status),
            other => UploadError::Unreachable(other),
        })?;
    validate(&answer, bytes).ok_or(UploadError::Malformed)
}

fn too_large(bytes: u64, max: u64) -> UploadError {
    UploadError::TooLarge { bytes, max }
}

/// 15 s, plus 1 s per started 256 KiB, at most 180 s.
fn upload_timeout(len: usize) -> Duration {
    let chunks = len.div_ceil(256 << 10) as u64;
    Duration::from_secs(15u64.saturating_add(chunks).min(180))
}

/// The daemon's upload cap when it offers uploads this app speaks.
fn offered_max(bytes: &[u8]) -> Option<u64> {
    #[derive(serde::Deserialize)]
    struct Response {
        status: String,
        capabilities: Capabilities,
    }
    #[derive(serde::Deserialize)]
    struct Capabilities {
        #[serde(default)]
        uploads: Option<Offer>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Offer {
        version: u64,
        path: String,
        max_bytes: u64,
    }
    let response = serde_json::from_slice::<Response>(bytes).ok()?;
    let offer = response.capabilities.uploads?;
    (response.status == "ok" && offer.version == VERSION && offer.path == OFFERED_PATH)
        .then_some(offer.max_bytes)
}

fn valid_extension(extension: &str) -> bool {
    (1..=16).contains(&extension.len())
        && extension
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

fn validate(answer: &[u8], sent: &[u8]) -> Option<Uploaded> {
    #[derive(serde::Deserialize)]
    struct Response {
        status: String,
        upload: Upload,
    }
    #[derive(serde::Deserialize)]
    struct Upload {
        id: String,
        path: String,
        bytes: u64,
        #[serde(rename = "type")]
        mime: String,
    }
    let Response { status, upload } = serde_json::from_slice(answer).ok()?;
    let id: String = Sha256::digest(sent)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let name = upload.path.rsplit('/').next()?;
    let extension = name
        .strip_prefix(id.as_str())
        .and_then(|rest| rest.strip_prefix('.'))?;
    let valid = status == "ok"
        && upload.id == id
        && upload.bytes == sent.len() as u64
        && upload.path.starts_with('/')
        && upload.path.len() <= MAX_PATH_BYTES
        && !upload.path.chars().any(char::is_control)
        && valid_extension(extension);
    // The file is stored, also when a later daemon names a type that this app
    // does not know (#1245): it is a plain file then.
    let known = TYPES.contains(&upload.mime.as_str());
    valid.then_some(Uploaded {
        id: upload.id,
        path: upload.path,
        bytes: upload.bytes,
        mime: if known {
            upload.mime
        } else {
            PLAIN_FILE.into()
        },
    })
}

#[cfg(all(test, unix))]
#[path = "upload_tests.rs"]
mod tests;
