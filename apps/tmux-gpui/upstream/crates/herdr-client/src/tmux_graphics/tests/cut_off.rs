//! What a cut-off leaves of a pane's graphics: nothing, and late frames of the
//! old delivery change nothing either.
use super::*;

#[test]
fn only_a_cut_off_lets_a_pane_come_back_as_a_new_incarnation() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let as_incarnation = |incarnation: &str| {
        let mut pane = committed(vector);
        Arc::get_mut(&mut pane.identity).unwrap().incarnation = incarnation.into();
        pane
    };
    let mut graphics = graphics();
    graphics.bind("pane", &as_incarnation("pane:1")).unwrap();
    graphics.bind("other", &as_incarnation("other:1")).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    graphics.cut_off("pane");
    graphics.reopened("pane");
    graphics.bind("pane", &as_incarnation("pane:2")).unwrap();
    graphics.bind("other", &as_incarnation("other:1")).unwrap();
    // A delivery without a cut-off before it allows nothing.
    graphics.reopened("pane");
    assert!(matches!(
        graphics.bind("pane", &as_incarnation("pane:3")),
        Err(Error::Lifetime)
    ));
}

#[test]
fn a_late_binary_piece_is_dropped_before_and_after_the_pane_is_open_again() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let image = &vector["state"]["images"][0];
    let bytes = STANDARD.decode(vector["bytes"].as_str().unwrap()).unwrap();
    let frame = |offset: usize| {
        let header = serde_json::to_vec(&json!({"pane":"pane","blob":{
            "digest":image["digest"],"format":image["format"],"width":image["width"],"height":image["height"],"total":image["bytes"],"offset":offset}})).unwrap();
        let mut frame = b"TGB1".to_vec();
        frame.extend((header.len() as u32).to_be_bytes());
        frame.extend(header);
        frame.extend(&bytes[offset..offset + 32]);
        frame
    };
    let mut enabled = vector["state"].clone();
    enabled["binaryBlobs"] = json!(true);
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &enabled, now);
    let old = graphics.accept_binary(&frame(0), now).unwrap();
    assert!(old.chunk.is_some());
    assert_eq!(
        graphics.cut_off("pane"),
        [image["digest"].as_str().unwrap().to_owned()]
    );
    let late = |graphics: &mut Graphics| {
        let update = graphics.accept_binary(&frame(32), now).unwrap();
        assert!(update.handled && update.chunk.is_none());
    };
    late(&mut graphics);
    graphics.reopened("pane");
    late(&mut graphics);
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &enabled, now);
    late(&mut graphics);
    // The image arrives from its start, and is whole.
    for (offset, whole) in [(0, false), (32, true)] {
        let update = graphics.accept_binary(&frame(offset), now).unwrap();
        assert_eq!(update.chunk.unwrap().complete_verified, whole);
    }
    // From then on a piece out of order is an error again.
    assert!(matches!(
        graphics.accept_binary(&frame(32), now),
        Err(Error::Ordering)
    ));
}

#[test]
fn a_late_local_image_is_released_until_the_pane_shows_again() {
    use crate::tmux_graphics::local::{LocalFrame, LocalImages, now_ms};
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let generation = uuid::Uuid::new_v4().to_string();
    let root = LocalImages {
        root: format!("/private/fixture/local-images-{generation}"),
        generation: generation.clone(),
    };
    let image = &vector["state"]["images"][0];
    let digest = image["digest"].as_str().unwrap();
    let frame = LocalFrame::parse(&json!({"type":"terminal-graphics-local","pane":"pane","generation":generation,"leaseId":uuid::Uuid::new_v4().to_string(),"path":format!("{}/local-images-Ab123x/{digest}{}",root.root,"a".repeat(32)),"expiresAt":now_ms()+30_000,"blob":{"digest":digest,"format":image["format"],"width":image["width"],"height":image["height"],"total":image["bytes"],"offset":0}}).to_string(),&root).unwrap();
    let mut enabled = vector["state"].clone();
    enabled["localFiles"] = json!(true);
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &enabled, now);
    let job = graphics.local_job(frame.clone()).unwrap().unwrap();
    graphics.cut_off("pane");
    assert!(!graphics.local_current(&job));
    assert!(graphics.local_job(frame.clone()).unwrap().is_none());
    graphics.reopened("pane");
    assert!(graphics.local_job(frame.clone()).unwrap().is_none());
    state(&mut graphics, "pane", &enabled, now);
    assert!(graphics.local_job(frame.clone()).unwrap().is_none());
    graphics.bind("pane", &committed(vector)).unwrap();
    assert!(graphics.local_job(frame).unwrap().is_some());
}

#[test]
fn an_image_asked_for_before_the_cut_off_is_asked_for_again() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let pane = committed(vector);
    graphics.bind("pane", &pane).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    let asked = |graphics: &mut Graphics| {
        let requests = graphics.placements("pane", &pane, now).unwrap().requests;
        requests.iter().map(|r| r.digests.len()).sum::<usize>()
    };
    assert!(asked(&mut graphics) > 0);
    assert_eq!(asked(&mut graphics), 0);
    graphics.cut_off("pane");
    // An old state does not count, also when it arrives now.
    state(&mut graphics, "pane", &vector["state"], now);
    graphics.reopened("pane");
    assert_eq!(asked(&mut graphics), 0);
    state(&mut graphics, "pane", &vector["state"], now);
    assert!(asked(&mut graphics) > 0);
}

#[test]
fn an_old_image_that_starts_after_the_cut_off_is_dropped_whole() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let image = &vector["state"]["images"][0];
    let bytes = STANDARD.decode(vector["bytes"].as_str().unwrap()).unwrap();
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    assert!(graphics.cut_off("pane").is_empty());
    let late = |graphics: &mut Graphics, offset: usize| {
        let update = blob(
            graphics,
            "pane",
            image,
            offset,
            &bytes[offset..offset + 32],
            now,
        );
        assert!(update.unwrap().chunk.is_none());
    };
    late(&mut graphics, 0);
    graphics.reopened("pane");
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    late(&mut graphics, 32);
}

/// Two panes show one image and both send it; the first owns the transfer.
#[test]
fn the_other_pane_sending_the_same_image_starts_it_again() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let image = &vector["state"]["images"][0];
    let bytes = STANDARD.decode(vector["bytes"].as_str().unwrap()).unwrap();
    for pane in ["pane", "other"] {
        graphics.bind(pane, &committed(vector)).unwrap();
        state(&mut graphics, pane, &vector["state"], now);
    }
    let send = |graphics: &mut Graphics, pane: &str, offset: usize| {
        let piece = &bytes[offset..offset + 32];
        blob(graphics, pane, image, offset, piece, now)
            .unwrap()
            .chunk
    };
    assert!(send(&mut graphics, "pane", 0).is_some());
    assert!(send(&mut graphics, "other", 0).is_none());
    graphics.cut_off("pane");
    assert!(send(&mut graphics, "other", 32).is_none());
    assert!(send(&mut graphics, "other", 0).is_some());
    let last = send(&mut graphics, "other", 32).unwrap();
    assert!(last.complete_verified);
}

#[test]
fn a_second_cut_off_does_not_forget_the_interrupted_image() {
    let vector = &vectors()[0];
    let now = Instant::now();
    let mut graphics = graphics();
    let image = &vector["state"]["images"][0];
    let bytes = STANDARD.decode(vector["bytes"].as_str().unwrap()).unwrap();
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    blob(&mut graphics, "pane", image, 0, &bytes[..32], now).unwrap();
    for _ in 0..2 {
        graphics.cut_off("pane");
        graphics.reopened("pane");
    }
    graphics.bind("pane", &committed(vector)).unwrap();
    state(&mut graphics, "pane", &vector["state"], now);
    let late = blob(&mut graphics, "pane", image, 32, &bytes[32..64], now);
    assert!(late.unwrap().chunk.is_none());
}
