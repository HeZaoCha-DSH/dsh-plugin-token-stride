use crate::fnv1a_hex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

const MAX_SESSIONS: usize = 256;
const MAX_RECORDS_PER_SESSION: usize = 48;
const MAX_BYTES_PER_SESSION: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DedupDecision {
    pub kind: String, // "full" | "unchanged" | "diff"
    pub text: String,
    pub ref_call_id: Option<String>,
    pub raw_bytes: usize,
    pub output_bytes: usize,
    pub bytes_saved: usize,
}

#[derive(Debug, Clone)]
struct ReadEntry {
    key: String,
    call_id: String,
    content_hash: String,
    content: String,
}

#[derive(Debug, Default)]
struct SessionDedup {
    total_bytes: usize,
    records: VecDeque<ReadEntry>,
}

#[derive(Debug, Default)]
pub struct ReadDedupStore {
    session_order: VecDeque<String>,
    sessions: HashMap<String, SessionDedup>,
}

impl ReadDedupStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn check_or_record(
        &mut self,
        session_id: &str,
        key: &str,
        call_id: &str,
        content: &str,
        live_call_ids: &[String],
    ) -> DedupDecision {
        let raw_bytes = content.len();
        let live_set: HashSet<&str> = live_call_ids.iter().map(String::as_str).collect();
        let bucket = self.ensure_session(session_id);

        // Invalidate records whose prior tool result is no longer in the live LLM context window.
        if !live_set.is_empty() {
            let mut retained = VecDeque::with_capacity(bucket.records.len());
            let mut new_bytes = 0usize;
            for rec in bucket.records.drain(..) {
                if live_set.contains(rec.call_id.as_str()) {
                    new_bytes = new_bytes.saturating_add(rec.content.len());
                    retained.push_back(rec);
                }
            }
            bucket.records = retained;
            bucket.total_bytes = new_bytes;
        }

        let new_hash = fnv1a_hex(content.as_bytes());
        if let Some(prev) = bucket.records.iter().rev().find(|r| r.key == key).cloned() {
            if prev.content_hash == new_hash && prev.content == content {
                let placeholder = format!(
                    "[token-stride dedup] Content unchanged for `{key}` (matches previous tool result callId={}; {raw_bytes} bytes omitted).",
                    prev.call_id
                );
                let out_len = placeholder.len();
                return DedupDecision {
                    kind: "unchanged".to_owned(),
                    text: placeholder,
                    ref_call_id: Some(prev.call_id),
                    raw_bytes,
                    output_bytes: out_len,
                    bytes_saved: raw_bytes.saturating_sub(out_len),
                };
            }

            if let Some(diff_body) = compact_line_diff(&prev.content, content, key, &prev.call_id)
                && diff_body.len() * 100 < raw_bytes * 65
            {
                let out_len = diff_body.len();
                self.push_record(session_id, key, call_id, new_hash, content);
                return DedupDecision {
                    kind: "diff".to_owned(),
                    text: diff_body,
                    ref_call_id: Some(prev.call_id),
                    raw_bytes,
                    output_bytes: out_len,
                    bytes_saved: raw_bytes.saturating_sub(out_len),
                };
            }
        }

        self.push_record(session_id, key, call_id, new_hash, content);
        DedupDecision {
            kind: "full".to_owned(),
            text: content.to_owned(),
            ref_call_id: None,
            raw_bytes,
            output_bytes: raw_bytes,
            bytes_saved: 0,
        }
    }

    fn ensure_session(&mut self, session_id: &str) -> &mut SessionDedup {
        if !self.sessions.contains_key(session_id) {
            while self.sessions.len() >= MAX_SESSIONS {
                if let Some(oldest) = self.session_order.pop_front() {
                    self.sessions.remove(&oldest);
                } else {
                    break;
                }
            }
            self.session_order.push_back(session_id.to_owned());
            self.sessions
                .insert(session_id.to_owned(), SessionDedup::default());
        }
        self.sessions.entry(session_id.to_owned()).or_default()
    }

    fn push_record(
        &mut self,
        session_id: &str,
        key: &str,
        call_id: &str,
        content_hash: String,
        content: &str,
    ) {
        if content.len() > MAX_BYTES_PER_SESSION / 2 {
            return;
        }
        let bucket = self.ensure_session(session_id);
        let bytes = content.len();
        while bucket.records.len() >= MAX_RECORDS_PER_SESSION
            || bucket.total_bytes.saturating_add(bytes) > MAX_BYTES_PER_SESSION
        {
            if let Some(old) = bucket.records.pop_front() {
                bucket.total_bytes = bucket.total_bytes.saturating_sub(old.content.len());
            } else {
                break;
            }
        }
        bucket.total_bytes = bucket.total_bytes.saturating_add(bytes);
        bucket.records.push_back(ReadEntry {
            key: key.to_owned(),
            call_id: call_id.to_owned(),
            content_hash,
            content: content.to_owned(),
        });
    }

    pub fn dispose_session(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.session_order.retain(|id| id != session_id);
    }
}

/// Computes a fast prefix/suffix-anchored line diff when changes are localized (< 25% of lines).
fn compact_line_diff(old: &str, new: &str, key: &str, ref_call_id: &str) -> Option<String> {
    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();
    let max_len = old_lines.len().max(new_lines.len());
    if max_len < 12 {
        return None;
    }

    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }

    let mut suffix = 0usize;
    while suffix < (old_lines.len() - prefix)
        && suffix < (new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let old_changed = old_lines.len().saturating_sub(prefix + suffix);
    let new_changed = new_lines.len().saturating_sub(prefix + suffix);
    let changed = old_changed.max(new_changed);
    if changed == 0 || changed * 4 > max_len {
        return None;
    }

    let ctx_before = prefix.saturating_sub(2);
    let ctx_after_end = (new_lines.len() - suffix + 2).min(new_lines.len());
    let mut out = format!(
        "[token-stride incremental diff] `{key}` vs callId={ref_call_id} (lines {}-{} changed; {} unchanged lines omitted):\n",
        prefix + 1,
        (prefix + new_changed).max(prefix + 1),
        prefix + suffix
    );
    for (idx, line) in new_lines[ctx_before..prefix].iter().enumerate() {
        out.push_str(&format!("  {} | {line}\n", ctx_before + idx + 1));
    }
    for (idx, line) in old_lines[prefix..(old_lines.len() - suffix)]
        .iter()
        .enumerate()
    {
        out.push_str(&format!("- {} | {line}\n", prefix + idx + 1));
    }
    for (idx, line) in new_lines[prefix..(new_lines.len() - suffix)]
        .iter()
        .enumerate()
    {
        out.push_str(&format!("+ {} | {line}\n", prefix + idx + 1));
    }
    let after_start = new_lines.len() - suffix;
    for (idx, line) in new_lines[after_start..ctx_after_end].iter().enumerate() {
        out.push_str(&format!("  {} | {line}\n", after_start + idx + 1));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_unchanged_and_incremental_diff() {
        let mut store = ReadDedupStore::new();
        let base: String = (1..=60)
            .map(|i| format!("line {i}: const x{i} = {i};\n"))
            .collect();

        let d1 = store.check_or_record("s1", "src/a.ts:1-60", "c1", &base, &[]);
        assert_eq!(d1.kind, "full");

        let d2 = store.check_or_record("s1", "src/a.ts:1-60", "c2", &base, &["c1".to_owned()]);
        assert_eq!(d2.kind, "unchanged");
        assert!(d2.bytes_saved > 800);

        let modified = base.replace("const x30 = 30;", "const x30 = 999;");
        let d3 = store.check_or_record("s1", "src/a.ts:1-60", "c3", &modified, &["c1".to_owned()]);
        assert_eq!(d3.kind, "diff");
        assert!(d3.text.contains("- 30 | line 30: const x30 = 30;"));
        assert!(d3.text.contains("+ 30 | line 30: const x30 = 999;"));
        assert!(d3.bytes_saved > 600);
    }

    #[test]
    fn invalidates_when_prior_call_evicted_from_context() {
        let mut store = ReadDedupStore::new();
        let base = "hello world\n".repeat(40);
        store.check_or_record("s1", "a.txt", "c1", &base, &[]);
        let d2 = store.check_or_record("s1", "a.txt", "c2", &base, &["c99".to_owned()]);
        assert_eq!(d2.kind, "full");
    }
}
