//! Rows of a list a later daemon may have added to (#1190). One row this app
//! can't read is left out and the rest stands; a list of which no row reads is
//! refused as a whole, so it never looks empty.
use serde::de::DeserializeOwned;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// The rows of `values` that read as `T` and that `accepts` takes. `None`:
/// there are rows, and none of them does.
pub(super) fn readable<T: DeserializeOwned>(
    list: &'static str,
    values: Vec<serde_json::Value>,
    accepts: impl Fn(&T) -> bool,
) -> Option<Vec<T>> {
    let total = values.len();
    let rows: Vec<T> = (values.into_iter())
        .filter_map(|value| serde_json::from_value(value).ok())
        .filter(accepts)
        .collect();
    let left_out = total - rows.len();
    if left_out > 0 && news(&REPORTED, list, left_out) {
        tracing::warn!(
            category = "later_daemon",
            list,
            left_out,
            total,
            "Left out rows this version can't read"
        );
    }
    (total == 0 || !rows.is_empty()).then_some(rows)
}

type Reported = Mutex<BTreeMap<&'static str, usize>>;
static REPORTED: Reported = Mutex::new(BTreeMap::new());
/// Whether `left_out` is more than `list` last reported. The lists are read
/// again and again: the log gets one line, not one per read.
fn news(reported: &Reported, list: &'static str, left_out: usize) -> bool {
    reported.lock().is_ok_and(|mut reported| {
        let last = reported.entry(list).or_default();
        let more = left_out > *last;
        *last = left_out.max(*last);
        more
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn one_unreadable_row_is_left_out_and_a_wholly_unreadable_list_is_not_empty() {
        let read = |values| readable::<u8>("test", values, |value| *value != 9);
        assert_eq!(read(vec![]), Some(vec![]));
        assert_eq!(
            read(vec![json!(1), json!("x"), json!(9), json!(2)]),
            Some(vec![1, 2])
        );
        assert_eq!(read(vec![json!("x"), json!(9)]), None);
    }
    #[test]
    fn a_list_is_reported_once_and_again_only_when_more_is_left_out() {
        let reported = Reported::default();
        let asked = [("a", 1), ("a", 1), ("b", 1), ("a", 3), ("a", 2), ("a", 3)];
        let told = asked.map(|(list, left_out)| news(&reported, list, left_out));
        assert_eq!(told, [true, false, true, true, false, false]);
    }
}
