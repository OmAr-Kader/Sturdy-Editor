//! Git-style line diff for Compare mode. The editor (new text) is on the left, the file as it is
//! on disk (old text) on the right; changed lines carry word-level highlights.
use serde::Serialize;
use similar::{Algorithm, ChangeTag, DiffOp, TextDiff};
use std::time::Duration;

/// One line that differs. `s` = the line cut into (emphasised, text) pieces.
#[derive(Serialize)]
pub struct Line {
    pub i: usize,
    pub s: Vec<(bool, String)>,
}

#[derive(Serialize, Default)]
pub struct DiffResult {
    /// changed lines of the NEW text (left, editable)
    pub new: Vec<Line>,
    /// changed lines of the OLD text (right, read-only)
    pub old: Vec<Line>,
    /// for every NEW line, the OLD line that sits at the same place (scroll sync)
    pub map: Vec<usize>,
}

fn pieces(c: &similar::InlineChange<'_, str>) -> Vec<(bool, String)> {
    let mut out: Vec<(bool, String)> = c.iter_strings_lossy().map(|(e, t)| (e, t.into_owned())).collect();
    if let Some(last) = out.last_mut() {
        let t = last.1.trim_end_matches(['\n', '\r']).len();
        last.1.truncate(t);
    }
    out.retain(|p| !p.1.is_empty());
    out
}

pub fn diff(old: &str, new: &str) -> DiffResult {
    let d = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .timeout(Duration::from_millis(800))
        .diff_lines(old, new);
    let mut r = DiffResult::default();
    for op in d.ops() {
        match *op {
            DiffOp::Equal { old_index, new_index, len } => {
                r.map.extend((0..len).map(|k| old_index + k));
                let _ = new_index;
            }
            DiffOp::Insert { old_index, new_len, .. } => r.map.extend((0..new_len).map(|_| old_index)),
            DiffOp::Delete { .. } => {}
            DiffOp::Replace { old_index, old_len, new_len, .. } => {
                r.map.extend((0..new_len).map(|k| old_index + k.min(old_len.saturating_sub(1))));
            }
        }
        for c in d.iter_inline_changes(op) {
            match c.tag() {
                ChangeTag::Delete => {
                    if let Some(i) = c.old_index() {
                        r.old.push(Line { i, s: pieces(&c) });
                    }
                }
                ChangeTag::Insert => {
                    if let Some(i) = c.new_index() {
                        r.new.push(Line { i, s: pieces(&c) });
                    }
                }
                ChangeTag::Equal => {}
            }
        }
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marks_changed_lines_and_words() {
        let r = diff("a\nb one\nc\n", "a\nb two\nx\nc\n");
        assert_eq!(r.new.iter().map(|l| l.i).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(r.old.iter().map(|l| l.i).collect::<Vec<_>>(), vec![1]);
        assert!(r.new[0].s.iter().any(|p| p.0 && p.1.contains("two")));
        assert_eq!(r.map.len(), 4);
        assert!(diff("same\n", "same\n").new.is_empty());
    }
}
