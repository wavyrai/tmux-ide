//! "Forward port…" (#899): the command, and the rows of its picker. Typing a
//! port offers to forward it; the window's open forwards can be stopped here.
use super::{Row, Target, commands::Action};
use crate::tmux_snapshot::port_forwards::{PortForwards, parse_port};

fn matches(label: &str, query: &str) -> bool {
    let query = query.to_lowercase();
    query
        .split_whitespace()
        .all(|term| label.to_lowercase().contains(term))
}

/// The command palette's rows: "Forward port…" while the window shows a
/// remote machine, and a stop row per open forward.
pub(super) fn command_rows(forwards: &PortForwards, query: &str) -> Vec<Row> {
    let mut rows = Vec::new();
    if forwards.available() && matches("Forward port…", query) {
        rows.push(Row {
            target: Target::Command(Action::ForwardPort),
            label: "Forward port…".into(),
        });
    }
    rows.extend(stop_rows(forwards, query));
    rows
}

fn stop_rows(forwards: &PortForwards, query: &str) -> Vec<Row> {
    (forwards.list().into_iter())
        .map(|(remote, label)| Row {
            target: Target::StopForward(remote),
            label: format!("Stop forward {label}"),
        })
        .filter(|row| matches(&row.label, query))
        .collect()
}

/// The "Forward port…" picker: the typed port, then the open forwards.
pub(super) fn rows(forwards: &PortForwards, machine: &str, text: &str) -> Vec<Row> {
    let mut rows = Vec::new();
    if let Some(port) = parse_port(text) {
        let label = match forwards.opening() {
            Some(opening) => format!("Opening port {opening}…"),
            None => format!("Forward port {port} from {machine} to this Mac"),
        };
        rows.push(Row {
            target: Target::ForwardPort(port),
            label,
        });
    }
    rows.extend(stop_rows(forwards, ""));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_port_is_one_row_and_anything_else_none() {
        let forwards = PortForwards::default();
        let typed = rows(&forwards, "box", "3000");
        assert_eq!(typed.len(), 1);
        assert_eq!(typed[0].label, "Forward port 3000 from box to this Mac");
        assert!(matches!(typed[0].target, Target::ForwardPort(3000)));
        for text in ["", "abc", "0", "70000", "localhost:3000"] {
            assert!(rows(&forwards, "box", text).is_empty(), "{text}");
        }
    }

    #[test]
    fn the_command_needs_a_remote_machine() {
        // No owner: the window shows no machine it could forward from.
        assert!(command_rows(&PortForwards::default(), "").is_empty());
    }
}
