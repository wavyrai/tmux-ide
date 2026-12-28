//! The examples of what a later daemon sends (#1190), for the tests of each
//! wire. They are in `packages/contracts/fixtures/from-the-future`, whose own
//! test keeps them complete: a new set of values there needs an example, and
//! then an answer in the Rust test.
#![allow(clippy::unwrap_used)]
use serde_json::{Value, json};
use std::path::Path;

pub(crate) const LATER: &str = "from_the_future";

pub(crate) fn contracts(file: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../packages/contracts")
        .join(file);
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}
/// Each example's `adds` and frame.
pub(crate) fn examples(name: &str) -> Vec<(String, Value)> {
    with_today(name)
        .into_iter()
        .map(|(adds, frame, _)| (adds, frame))
        .collect()
}
/// Each example's `adds`, its frame, and the frame with today's value.
pub(crate) fn with_today(name: &str) -> Vec<(String, Value, Value)> {
    let file = contracts(&format!("fixtures/from-the-future/{name}.json"));
    let examples = file["examples"].as_array().unwrap();
    assert!(!examples.is_empty());
    (examples.iter())
        .map(|e| {
            let today =
                (e["frame"].to_string()).replace(&json!(LATER).to_string(), &e["now"].to_string());
            let adds = e["adds"].as_str().unwrap().to_owned();
            (
                adds,
                e["frame"].clone(),
                serde_json::from_str(&today).unwrap(),
            )
        })
        .collect()
}
/// `value` with a field no one knows in every object, except where the
/// contract itself allows anything, and in what proves which daemon, server
/// or pane this is.
pub(crate) fn with_extra_fields(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            let mut fields: serde_json::Map<_, _> = (fields.iter())
                .map(|(key, value)| match key.as_str() {
                    "input" | "server" | "nativeIdentity" | "interactionEndpoint" => {
                        (key.clone(), value.clone())
                    }
                    _ => (key.clone(), with_extra_fields(value)),
                })
                .collect();
            fields.insert(LATER.into(), json!({"added": true}));
            fields.into()
        }
        Value::Array(values) => values.iter().map(with_extra_fields).collect(),
        other => other.clone(),
    }
}
