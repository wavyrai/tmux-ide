use super::*;
fn binary_vectors() -> Vec<Value> {
    serde_json::from_str(include_str!("binary-vectors.json")).unwrap()
}
#[test]
fn binary_typescript_lifecycle_has_identical_canonical_hashes_and_shared_rows() {
    let mut store = Store::default();
    let mut old = None;
    for (index, vector) in binary_vectors().iter().enumerate() {
        let bytes: Vec<u8> = serde_json::from_value(vector["bytes"].clone()).unwrap();
        assert_eq!(
            hash_representation(&bytes),
            vector["representationHash"].as_str().unwrap()
        );
        let result = store
            .apply(
                decode_binary(&bytes).unwrap(),
                vector["canonicalHash"].as_str().unwrap(),
            )
            .unwrap();
        assert_eq!(result.revision, index as u64 + 1);
        if index == 0 {
            old = store.snapshot().cloned();
        }
        if index == 1 {
            assert_eq!(result.changed_rows, vec![1]);
            assert!(Arc::ptr_eq(
                &old.as_ref().unwrap().grid[0],
                &store.snapshot().unwrap().grid[0]
            ));
        }
        if index == 4 {
            assert!(store.snapshot().is_none());
        }
        for length in 0..bytes.len() {
            assert!(
                decode_binary(&bytes[..length]).is_err(),
                "truncation {index}:{length}"
            );
        }
        let mut trailing = bytes;
        trailing.push(0);
        assert!(decode_binary(&trailing).is_err());
    }
}
#[test]
fn binary_rejects_noncanonical_integer_unknown_tag_and_unbounded_row() {
    let bytes: Vec<u8> = serde_json::from_value(binary_vectors()[0]["bytes"].clone()).unwrap();
    let mut malformed = bytes.clone();
    malformed.splice(5..6, [0x81, 0]);
    assert!(decode_binary(&malformed).is_err());
    let mut malformed = bytes.clone();
    malformed[6] = 255;
    assert!(decode_binary(&malformed).is_err());
    let mut malformed = bytes;
    malformed[4] = 3;
    assert!(decode_binary(&malformed).is_err());
    // Seed tuple, dimensions 1x1, grid with a declared million rows.
    assert!(
        decode_binary(&[
            b'T', b'C', b'B', b'1', 0, 1, 3, 8, 1, 1, 1, 1, 3, 0xc0, 0x84, 0x3d
        ])
        .is_err()
    );
}

fn uint(bytes: &mut Vec<u8>, mut n: u64) {
    loop {
        let low = (n & 127) as u8;
        n >>= 7;
        bytes.push(low | if n > 0 { 128 } else { 0 });
        if n == 0 {
            break;
        }
    }
}
fn value(bytes: &mut Vec<u8>, v: &Value) {
    match v {
        Value::Null => bytes.push(0),
        Value::Number(n) => {
            bytes.push(1);
            uint(bytes, n.as_u64().unwrap());
        }
        Value::String(s) => {
            bytes.push(2);
            uint(bytes, s.len() as u64);
            bytes.extend(s.as_bytes());
        }
        Value::Array(a) => {
            bytes.push(3);
            uint(bytes, a.len() as u64);
            for child in a {
                value(bytes, child);
            }
        }
        _ => panic!("not a typed tuple"),
    }
}
#[test]
fn binary_blank_runs_have_absolute_cumulative_expansion_limit() {
    let mut compact: Value =
        serde_json::from_str(binary_vectors()[0]["wire"].as_str().unwrap()).unwrap();
    let row = json!([0, [[4096, " ", 1, 0, 0, 0]]]);
    compact["s"][0] = json!(4096);
    compact["s"][2] = json!([row.clone(), row.clone()]);
    compact["s"][3] = json!([]);
    let mut bytes = b"TCB1\x00\x01".to_vec();
    value(&mut bytes, &compact["s"]);
    let Update::Seed { snapshot, .. } = decode_binary(&bytes).unwrap() else {
        panic!("seed")
    };
    assert_eq!(snapshot.grid[0].len(), 4096);
    assert!(bytes.len() * 64 < 8192 || bytes.len() < 512);
    // Dimensions permit this history, but the cumulative expansion exceeds 1M cells.
    compact["s"][3] = json!(vec![row; 250]);
    let mut bytes = b"TCB1\x00\x01".to_vec();
    value(&mut bytes, &compact["s"]);
    assert!(matches!(
        decode_binary(&bytes),
        Err(Error::Invalid("cell budget"))
    ));
}
/// Capability 126 (#975): vectors from the TypeScript reference
/// (generate-scroll-vectors.ts).
fn scroll_vectors() -> Value {
    serde_json::from_str(include_str!("scroll-vectors.json")).unwrap()
}
fn vector_bytes(vector: &Value) -> Vec<u8> {
    serde_json::from_value(vector["bytes"].clone()).unwrap()
}
fn scroll_seeded() -> Store {
    let vectors = scroll_vectors();
    let mut store = Store::default();
    store
        .apply(
            decode_binary(&vector_bytes(&vectors["seed"])).unwrap(),
            vectors["seed"]["canonicalHash"].as_str().unwrap(),
        )
        .unwrap();
    store
}
#[test]
fn scroll_patch_applies_and_matches_hash() {
    let vectors = scroll_vectors();
    let mut store = scroll_seeded();
    let before = store.snapshot().cloned().unwrap();
    let update = decode_binary(&vector_bytes(&vectors["scroll"])).unwrap();
    let Update::Patch { patch, .. } = &update else {
        panic!("expected a patch");
    };
    assert_eq!(patch.scroll, Some((2, true)));
    assert_eq!(patch.rows.len(), 2);
    store
        .apply(update, vectors["scroll"]["canonicalHash"].as_str().unwrap())
        .unwrap();
    let after = store.snapshot().unwrap();
    // The held rows moved up are the same rows, not copies.
    assert!(Arc::ptr_eq(&before.grid[2], &after.grid[0]));
    assert!(Arc::ptr_eq(&before.grid[3], &after.grid[1]));
    let history = after.history.materialized().unwrap();
    assert!(Arc::ptr_eq(&before.grid[0], &history[1]));
}
#[test]
fn scroll_patch_missing_bottom_row_is_invalid() {
    let vectors = scroll_vectors();
    let mut store = scroll_seeded();
    let update = decode_binary(&vector_bytes(&vectors["missingBottomRow"])).unwrap();
    assert!(matches!(
        store.apply(update, vectors["scroll"]["canonicalHash"].as_str().unwrap()),
        Err(Error::Invalid("scroll row"))
    ));
}
/// A row named twice is invalid, in TypeScript too (review round 1, #975).
#[test]
fn scroll_patch_naming_a_row_twice_is_invalid() {
    let vectors = scroll_vectors();
    let mut store = scroll_seeded();
    let update = decode_binary(&vector_bytes(&vectors["repeatedRow"])).unwrap();
    assert!(matches!(
        store.apply(update, vectors["scroll"]["canonicalHash"].as_str().unwrap()),
        Err(Error::Invalid("dirty row"))
    ));
}
#[test]
fn scroll_patch_rejects_a_whole_screen_scroll_and_a_resize() {
    let mut store = scroll_seeded();
    let bytes = vector_bytes(&scroll_vectors()["scroll"]);
    let Update::Patch {
        base_revision,
        revision,
        mut patch,
    } = decode_binary(&bytes).unwrap()
    else {
        panic!("expected a patch");
    };
    patch.scroll = Some((4, true));
    let whole = Update::Patch {
        base_revision,
        revision,
        patch: patch.clone(),
    };
    assert!(matches!(
        store.apply(whole, "0000000000000000"),
        Err(Error::Invalid("scroll"))
    ));
    patch.scroll = Some((1, true));
    patch.dimensions = Some((4, 4));
    let resized = Update::Patch {
        base_revision,
        revision,
        patch,
    };
    assert!(matches!(
        store.apply(resized, "0000000000000000"),
        Err(Error::Invalid("scroll"))
    ));
}
#[test]
fn projection_patch_refuses_a_scroll_into_history() {
    let seeded = scroll_seeded();
    let mut prior = Snapshot::clone(seeded.snapshot().unwrap());
    let deferred = || DeferredHistory {
        rows: 0,
        digest: "0000000000000000".into(),
    };
    prior.history = History::Deferred(deferred());
    let Update::Patch { mut patch, .. } =
        decode_binary(&vector_bytes(&scroll_vectors()["scroll"])).unwrap()
    else {
        panic!("expected a patch");
    };
    patch.history_delta = None;
    assert!(matches!(
        store::apply_projection_patch(&prior, patch, deferred()),
        Err(Error::Invalid("projection history"))
    ));
}
