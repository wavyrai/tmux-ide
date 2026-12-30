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

/// A message of today from an example file that lists what a later version may
/// change in it (#1197). The daemon's tests hold the TypeScript side to the
/// same ones (`command-center/shared-messages.test.ts`).
pub(crate) fn message(file: &str, name: &str) -> Value {
    shared(file, name)["now"].clone()
}
/// The message once with each value that its schema allows at `pointer` today.
/// The daemon's tests keep that list complete (`values`).
pub(crate) fn with_values((file, name): (&str, &str), pointer: &str) -> Vec<Value> {
    let message = shared(file, name);
    let values = message["values"][pointer].as_array().unwrap();
    assert!(!values.is_empty());
    (values.iter())
        .map(|value| {
            let mut frame = message["now"].clone();
            *frame.pointer_mut(pointer).unwrap() = value.clone();
            frame
        })
        .collect()
}
/// `message` with the ids of a test's own daemon in place of the example's.
pub(crate) fn with_ids(message: &Value, ids: &[(&str, &str)]) -> Value {
    let text = (ids.iter()).fold(message.to_string(), |text, (from, to)| {
        text.replace(from, to)
    });
    serde_json::from_str(&text).unwrap()
}
fn shared(file: &str, name: &str) -> Value {
    let file = contracts(&format!("fixtures/from-the-future/{file}.json"));
    (file["messages"].as_array().unwrap().iter())
        .find(|message| message["name"] == name)
        .unwrap_or_else(|| panic!("no message {name}"))
        .clone()
}
/// Checks that `reader` does with every later form of the message what the
/// file says: reads it as it reads today's, or refuses it (`None`). Where the
/// file names #1245, that is what happens today, not what we want.
pub(crate) fn check_reader<T: PartialEq + std::fmt::Debug>(
    (file, name): (&str, &str),
    reader: &str,
    read: impl Fn(&Value) -> Option<T>,
) {
    let message = shared(file, name);
    let named = |list: &Value| list.as_array().unwrap().iter().any(|v| v == reader);
    assert!(named(&message["readers"]), "{name}: {reader} is no reader");
    let today = read(&message["now"]);
    assert!(today.is_some(), "{name}: {reader} refuses today's message");
    // What else the schema of today allows (`values` and `mayBe`, which the
    // daemon's tests keep complete): the reader takes that too.
    let absent = json!("absent");
    for (field, null) in [("values", None), ("mayBe", Some(Value::Null))] {
        for (pointer, forms) in message[field].as_object().into_iter().flatten() {
            let echoes = message["echoes"].as_array();
            if echoes.is_some_and(|all| all.contains(&json!(pointer))) {
                continue;
            }
            let (holder, key) = pointer.rsplit_once('/').unwrap();
            for form in forms.as_array().unwrap() {
                let mut frame = message["now"].clone();
                let holder = frame.pointer_mut(holder).unwrap();
                if null.is_some() && *form == absent {
                    holder.as_object_mut().unwrap().remove(key).unwrap();
                } else {
                    holder[key] = null.clone().unwrap_or_else(|| form.clone());
                }
                assert!(read(&frame).is_some(), "{name}: {reader}, {pointer} {form}");
            }
        }
    }
    let later = message["later"].as_array().unwrap();
    assert!(!later.is_empty());
    for change in later {
        let mut frame = message["now"].clone();
        for (pointer, value) in change["set"].as_object().unwrap() {
            let (holder, key) = pointer.rsplit_once('/').unwrap();
            let holder = frame.pointer_mut(holder).unwrap();
            holder[key] = value.clone();
        }
        let expected = if named(&change["refusedBy"]) {
            &None
        } else {
            &today
        };
        let adds = &change["adds"];
        assert_eq!(&read(&frame), expected, "{name}: {reader}, a later {adds}");
    }
}
