#![allow(clippy::unwrap_used)]
use super::*;
use flate2::{Compress, Compression, FlushCompress};

fn deflate(stream: &mut Compress, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 64);
    stream
        .compress_vec(payload, &mut out, FlushCompress::Sync)
        .unwrap();
    out.truncate(out.len() - 4);
    [vec![kind], out].concat()
}

fn text(inflated: Inflated) -> String {
    match inflated {
        Inflated::Text(text) => text,
        Inflated::Binary(_) => panic!("expected text"),
    }
}

fn binary(inflated: Inflated) -> Vec<u8> {
    match inflated {
        Inflated::Binary(bytes) => bytes,
        Inflated::Text(_) => panic!("expected binary"),
    }
}

#[test]
fn each_message_continues_the_one_deflate_stream() {
    let mut daemon = Compress::new(Compression::default(), false);
    let mut app = Inflater::new();
    for seq in 0..300 {
        let envelope = format!(r#"{{"type":"terminal-delivery-envelope","serverSeq":{seq}}}"#);
        let chunk: Vec<u8> = (0..1500u32).map(|i| (i * 7 + seq) as u8 % 64).collect();
        let sent = deflate(&mut daemon, TEXT, envelope.as_bytes());
        assert_eq!(text(app.inflate(&sent, 1 << 20).unwrap()), envelope);
        let sent = deflate(&mut daemon, BINARY, &chunk);
        assert_eq!(binary(app.inflate(&sent, 1 << 20).unwrap()), chunk);
    }
}

#[test]
fn a_stored_blob_passes_as_is_and_leaves_the_stream_alone() {
    let mut daemon = Compress::new(Compression::default(), false);
    let mut app = Inflater::new();
    let before = deflate(&mut daemon, TEXT, b"before");
    let after = deflate(&mut daemon, TEXT, b"after");
    let blob = [b"TGB2".as_slice(), &[9; 100]].concat();
    assert_eq!(text(app.inflate(&before, 1024).unwrap()), "before");
    let stored = [vec![STORED_BINARY], blob.clone()].concat();
    assert_eq!(binary(app.inflate(&stored, 1024).unwrap()), blob);
    assert_eq!(text(app.inflate(&after, 1024).unwrap()), "after");
}

#[test]
fn a_message_over_its_limit_is_refused_and_one_at_it_is_not() {
    let payload = vec![b'a'; 64 * 1024];
    let mut daemon = Compress::new(Compression::default(), false);
    let sent = deflate(&mut daemon, BINARY, &payload);
    // Deflates to well under a kilobyte: the bound is on what comes out.
    assert!(sent.len() < 1024);
    assert!(matches!(
        Inflater::new().inflate(&sent, payload.len() - 1),
        Err(Error::FrameBound)
    ));
    // Far over: refused as soon as the limit is passed, with input still left.
    assert!(matches!(
        Inflater::new().inflate(&sent, 1024),
        Err(Error::FrameBound)
    ));
    assert_eq!(
        binary(Inflater::new().inflate(&sent, payload.len()).unwrap()),
        payload
    );
    let stored = [vec![STORED_BINARY], vec![0; 10]].concat();
    assert!(matches!(
        Inflater::new().inflate(&stored, 9),
        Err(Error::FrameBound)
    ));
}

#[test]
fn an_unknown_kind_or_bad_body_is_a_frame_error() {
    assert!(matches!(
        Inflater::new().inflate(&[], 10),
        Err(Error::Frame)
    ));
    assert!(matches!(
        Inflater::new().inflate(&[0x03, 0x00], 10),
        Err(Error::Frame)
    ));
    // Invalid deflate (reserved block type 3).
    assert!(matches!(
        Inflater::new().inflate(&[TEXT, 0xff, 0xff], 10),
        Err(Error::Frame)
    ));
    // Text that is not UTF-8.
    let mut daemon = Compress::new(Compression::default(), false);
    let sent = deflate(&mut daemon, TEXT, &[0xc3, 0x28]);
    assert!(matches!(
        Inflater::new().inflate(&sent, 10),
        Err(Error::Frame)
    ));
}

/// The daemon's own encoder wrote these (compression_vectors/generate.mjs):
/// each message deflated with the plaintext before it as its dictionary, past
/// the daemon's 16 KiB window, with a stored graphics blob in the middle.
#[test]
fn the_app_reads_back_every_frame_the_daemon_encoder_wrote() {
    use base64::Engine as _;
    let decode = |value: &serde_json::Value| {
        base64::engine::general_purpose::STANDARD
            .decode(value.as_str().unwrap())
            .unwrap()
    };
    let vectors: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("compression_vectors/vectors.json")).unwrap();
    assert!(vectors.len() > 40);
    let mut app = Inflater::new();
    for vector in &vectors {
        let payload = decode(&vector["payload"]);
        let inflated = app.inflate(&decode(&vector["frame"]), 1 << 20).unwrap();
        if vector["binary"].as_bool().unwrap() {
            assert_eq!(binary(inflated), payload);
        } else {
            assert_eq!(text(inflated).into_bytes(), payload);
        }
    }
}

#[test]
fn a_body_that_ends_the_deflate_stream_is_a_frame_error() {
    // The stream lives as long as the connection: a final block would leave
    // the next message nothing to continue.
    let mut daemon = Compress::new(Compression::default(), false);
    let mut out = Vec::with_capacity(64);
    daemon
        .compress_vec(b"last", &mut out, FlushCompress::Finish)
        .unwrap();
    let sent = [vec![TEXT], out].concat();
    assert!(matches!(
        Inflater::new().inflate(&sent, 1024),
        Err(Error::Frame)
    ));
}
