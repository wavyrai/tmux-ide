//! An edit's diff as the chat kit draws it: the lines an agent's tool call
//! changed, worked out from the old and new text the daemon sends. A file
//! too large to diff line by line shows as removed then added.
use crate::chat_kit::model::{Diff, DiffLine};
use herdr_client::tmux_daemon::ToolDiff;

/// Past this many lines on either side the diff is not worked out line by
/// line: the table it needs grows with the product of the two.
const MAX_LINES: usize = 2_000;
/// Unchanged lines kept around each change.
const CONTEXT: usize = 3;

/// The diff of one tool call's edits, one hunk header per file.
pub(super) fn diff(edits: &[ToolDiff]) -> Option<Diff> {
    if edits.is_empty() {
        return None;
    }
    let mut lines = Vec::new();
    for edit in edits {
        lines.push(DiffLine::Hunk(edit.path.clone()));
        let old: Vec<&str> = edit.old_text.as_deref().map_or_else(Vec::new, split);
        let new = split(&edit.new_text);
        lines.extend(changes(&old, &new));
    }
    Some(Diff { lines, open: false })
}

fn split(text: &str) -> Vec<&str> {
    text.lines().collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    Same,
    Del,
    Add,
}

/// The changed lines of `old` → `new`, with a little context, numbered as
/// the kit shows them: old numbers on removed lines, new numbers on added
/// and context lines.
fn changes(old: &[&str], new: &[&str]) -> Vec<DiffLine> {
    let ops = script(old, new);
    // Keep only lines within CONTEXT of a change.
    let changed: Vec<usize> = (0..ops.len()).filter(|&i| ops[i] != Op::Same).collect();
    let near = |i: usize| {
        changed
            .binary_search_by(|&c| {
                if c + CONTEXT < i {
                    std::cmp::Ordering::Less
                } else if c > i + CONTEXT {
                    std::cmp::Ordering::Greater
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .is_ok()
    };
    let (mut o, mut n) = (0usize, 0usize);
    let mut out = Vec::new();
    for (i, op) in ops.iter().enumerate() {
        match op {
            Op::Same => {
                if near(i) {
                    out.push(DiffLine::Context(number(n), old[o].to_owned()));
                }
                o += 1;
                n += 1;
            }
            Op::Del => {
                out.push(DiffLine::Removed(number(o), old[o].to_owned()));
                o += 1;
            }
            Op::Add => {
                out.push(DiffLine::Added(number(n), new[n].to_owned()));
                n += 1;
            }
        }
    }
    out
}

fn number(index: usize) -> u32 {
    u32::try_from(index + 1).unwrap_or(u32::MAX)
}

/// The edit script: a longest common subsequence of lines, removals before
/// additions at each change. Too large an input is all removed, then all
/// added.
fn script(old: &[&str], new: &[&str]) -> Vec<Op> {
    // Common head and tail cost nothing to match.
    let head = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let tail = old[head..]
        .iter()
        .rev()
        .zip(new[head..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&old[head..old.len() - tail], &new[head..new.len() - tail]);
    let mut ops = vec![Op::Same; head];
    if a.len() > MAX_LINES || b.len() > MAX_LINES {
        ops.extend(std::iter::repeat_n(Op::Del, a.len()));
        ops.extend(std::iter::repeat_n(Op::Add, b.len()));
    } else {
        ops.extend(lcs(a, b));
    }
    ops.extend(std::iter::repeat_n(Op::Same, tail));
    ops
}

fn lcs(a: &[&str], b: &[&str]) -> Vec<Op> {
    let (n, m) = (a.len(), b.len());
    // table[i][j]: the LCS length of a[i..] and b[j..].
    let mut table = vec![0u32; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[at(i, j)] = if a[i] == b[j] {
                table[at(i + 1, j + 1)] + 1
            } else {
                table[at(i + 1, j)].max(table[at(i, j + 1)])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut ops = Vec::with_capacity(n + m);
    while i < n || j < m {
        if i < n && j < m && a[i] == b[j] {
            ops.push(Op::Same);
            i += 1;
            j += 1;
        } else if i < n && (j == m || table[at(i + 1, j)] >= table[at(i, j + 1)]) {
            ops.push(Op::Del);
            i += 1;
        } else {
            ops.push(Op::Add);
            j += 1;
        }
    }
    ops
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn edit(old: Option<&str>, new: &str) -> ToolDiff {
        ToolDiff {
            path: "src/greet.sh".into(),
            old_text: old.map(str::to_owned),
            new_text: new.into(),
        }
    }

    #[test]
    fn a_changed_line_is_removed_then_added_with_its_context() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
        let new = "a\nb\nc\nd\nE\nf\ng\nh\ni\n";
        let diff = diff(&[edit(Some(old), new)]).unwrap();
        assert_eq!(
            diff.lines,
            vec![
                DiffLine::Hunk("src/greet.sh".into()),
                DiffLine::Context(2, "b".into()),
                DiffLine::Context(3, "c".into()),
                DiffLine::Context(4, "d".into()),
                DiffLine::Removed(5, "e".into()),
                DiffLine::Added(5, "E".into()),
                DiffLine::Context(6, "f".into()),
                DiffLine::Context(7, "g".into()),
                DiffLine::Context(8, "h".into()),
            ]
        );
        assert_eq!(diff.counts(), (1, 1));
        assert!(!diff.open);
    }

    #[test]
    fn a_new_file_is_all_added_and_no_edit_is_no_diff() {
        let diff = diff(&[edit(None, "one\ntwo")]).unwrap();
        assert_eq!(diff.counts(), (2, 0));
        assert_eq!(diff.lines[1], DiffLine::Added(1, "one".into()));
        assert!(super::diff(&[]).is_none());
    }

    #[test]
    fn an_insert_keeps_the_numbers_of_both_sides() {
        let lines = changes(&["a", "b"], &["a", "x", "b"]);
        assert_eq!(
            lines,
            vec![
                DiffLine::Context(1, "a".into()),
                DiffLine::Added(2, "x".into()),
                DiffLine::Context(3, "b".into()),
            ]
        );
    }

    #[test]
    fn a_huge_edit_is_removed_then_added_without_the_table() {
        let old: Vec<String> = (0..MAX_LINES + 1).map(|i| format!("o{i}")).collect();
        let new: Vec<String> = (0..3).map(|i| format!("n{i}")).collect();
        let old: Vec<&str> = old.iter().map(String::as_str).collect();
        let new: Vec<&str> = new.iter().map(String::as_str).collect();
        let ops = script(&old, &new);
        assert_eq!(
            ops.iter().filter(|op| **op == Op::Del).count(),
            MAX_LINES + 1
        );
        assert_eq!(ops.iter().filter(|op| **op == Op::Add).count(), 3);
    }
}
