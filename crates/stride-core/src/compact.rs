use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

const MAX_REFS_PER_SESSION: usize = 64;
const MAX_BYTES_PER_SESSION: usize = 32 * 1024 * 1024;
const MAX_SESSIONS: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactResult {
    pub compacted: bool,
    pub kind: String,
    pub text: String,
    pub raw_bytes: usize,
    pub compacted_bytes: usize,
    pub ref_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefReadResult {
    pub found: bool,
    pub text: String,
    pub total_lines: usize,
    pub returned_lines: usize,
    pub next_offset: Option<usize>,
    pub complete: bool,
}

#[derive(Debug, Default)]
struct SessionRefs {
    seq: u64,
    total_bytes: usize,
    order: VecDeque<String>,
    items: HashMap<String, String>,
}

#[derive(Debug, Default)]
pub struct RefStore {
    session_order: VecDeque<String>,
    sessions: HashMap<String, SessionRefs>,
}

impl RefStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn put(&mut self, session_id: &str, raw: String) -> String {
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
                .insert(session_id.to_owned(), SessionRefs::default());
        }

        let bucket = self.sessions.entry(session_id.to_owned()).or_default();
        bucket.seq = bucket.seq.saturating_add(1);
        let ref_id = format!("ref:out-{:03}", bucket.seq);

        // Cap a single stored payload at MAX_BYTES_PER_SESSION / 2 so one giant output cannot thrash everything.
        let stored = if raw.len() > MAX_BYTES_PER_SESSION / 2 {
            truncate_utf8(&raw, MAX_BYTES_PER_SESSION / 2).to_owned()
        } else {
            raw
        };
        let bytes = stored.len();

        while bucket.items.len() >= MAX_REFS_PER_SESSION
            || bucket.total_bytes.saturating_add(bytes) > MAX_BYTES_PER_SESSION
        {
            if let Some(old_id) = bucket.order.pop_front() {
                if let Some(removed) = bucket.items.remove(&old_id) {
                    bucket.total_bytes = bucket.total_bytes.saturating_sub(removed.len());
                }
            } else {
                break;
            }
        }

        bucket.total_bytes = bucket.total_bytes.saturating_add(bytes);
        bucket.order.push_back(ref_id.clone());
        bucket.items.insert(ref_id.clone(), stored);
        ref_id
    }

    pub fn read(
        &self,
        session_id: &str,
        ref_id: &str,
        offset_line: usize,
        limit_lines: usize,
        keyword: Option<&str>,
    ) -> RefReadResult {
        let Some(raw) = self
            .sessions
            .get(session_id)
            .and_then(|s| s.items.get(ref_id))
        else {
            return RefReadResult {
                found: false,
                text: format!("Reference {ref_id} not found or evicted."),
                total_lines: 0,
                returned_lines: 0,
                next_offset: None,
                complete: true,
            };
        };

        let kw_lower = keyword
            .filter(|kw| !kw.is_empty())
            .map(str::to_ascii_lowercase);
        let all_lines: Vec<(usize, &str)> = raw
            .lines()
            .enumerate()
            .map(|(idx, line)| (idx + 1, line))
            .filter(|(_, line)| match kw_lower.as_deref() {
                Some(kw) => line.to_ascii_lowercase().contains(kw),
                None => true,
            })
            .collect();

        let total_lines = all_lines.len();
        let start = offset_line.saturating_sub(1).min(total_lines);
        let limit = limit_lines.clamp(1, 500);
        let end = start.saturating_add(limit).min(total_lines);
        let slice = &all_lines[start..end];

        let mut out = String::new();
        for (line_no, line) in slice {
            out.push_str(&format!("{line_no} | {line}\n"));
        }
        let complete = end >= total_lines;
        RefReadResult {
            found: true,
            text: out,
            total_lines,
            returned_lines: slice.len(),
            next_offset: if complete { None } else { Some(end + 1) },
            complete,
        }
    }

    pub fn dispose_session(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.session_order.retain(|id| id != session_id);
    }
}

/// Strip ANSI escape sequences, collapse `\r` progress overwrites, and fold consecutive identical lines.
pub fn clean_terminal_text(raw: &str) -> String {
    let stripped = strip_ansi(raw);
    let mut cleaned_lines: Vec<String> = Vec::new();
    let mut prev_line: Option<String> = None;
    let mut repeat_count: usize = 0;

    for raw_line in stripped.split('\n') {
        let no_crlf = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let line = match no_crlf.rfind('\r') {
            Some(pos) => &no_crlf[pos + 1..],
            None => no_crlf,
        };
        if prev_line.as_deref() == Some(line) {
            repeat_count += 1;
            continue;
        }
        if repeat_count > 0 {
            cleaned_lines.push(format!("... [repeated {repeat_count} more times]"));
            repeat_count = 0;
        }
        cleaned_lines.push(line.to_owned());
        prev_line = Some(line.to_owned());
    }
    if repeat_count > 0 {
        cleaned_lines.push(format!("... [repeated {repeat_count} more times]"));
    }
    cleaned_lines.join("\n")
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub fn compact_shell_output(
    store: &mut RefStore,
    session_id: &str,
    raw: &str,
    max_bytes: usize,
) -> CompactResult {
    let raw_bytes = raw.len();
    let cleaned = clean_terminal_text(raw);
    let budget = max_bytes.max(512);

    if cleaned.len() <= budget {
        let normalized = raw.replace("\r\n", "\n");
        let compacted = cleaned != normalized && cleaned.len() < raw_bytes;
        return CompactResult {
            compacted,
            kind: "shell-clean".to_owned(),
            compacted_bytes: cleaned.len(),
            text: cleaned,
            raw_bytes,
            ref_id: None,
        };
    }

    let (kind, body) = if is_git_diff(&cleaned) {
        ("shell-git-diff", fold_git_diff(&cleaned, budget))
    } else if is_test_output(&cleaned) {
        ("shell-test", fold_test_output(&cleaned, budget))
    } else if is_compiler_output(&cleaned) {
        ("shell-compiler", fold_compiler_output(&cleaned, budget))
    } else {
        ("shell-head-tail", head_tail_slice(&cleaned, budget))
    };

    let ref_id = store.put(session_id, cleaned);
    let final_text = format!(
        "{body}\n\n[token-stride compacted {raw_bytes}B -> {}B ({kind}); full log stored at {ref_id} — use stride_read_ref to inspect lines or filter by keyword]",
        body.len()
    );
    CompactResult {
        compacted: true,
        kind: kind.to_owned(),
        compacted_bytes: final_text.len(),
        text: final_text,
        raw_bytes,
        ref_id: Some(ref_id),
    }
}

fn is_git_diff(text: &str) -> bool {
    text.contains("diff --git ") && (text.contains("\n@@ ") || text.starts_with("diff --git "))
}

fn fold_git_diff(text: &str, budget: usize) -> String {
    let mut files: Vec<String> = Vec::new();
    let mut current_file: Option<String> = None;
    let mut adds = 0usize;
    let mut dels = 0usize;

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(prev) = current_file.take() {
                files.push(format!("  {prev} (+{adds} -{dels})"));
            }
            current_file = Some(rest.to_owned());
            adds = 0;
            dels = 0;
        } else if line.starts_with('+') && !line.starts_with("+++") {
            adds += 1;
        } else if line.starts_with('-') && !line.starts_with("---") {
            dels += 1;
        }
    }
    if let Some(prev) = current_file {
        files.push(format!("  {prev} (+{adds} -{dels})"));
    }

    let mut summary = format!(
        "Git diff summary ({} files):\n{}\n\nPreview:\n",
        files.len(),
        files.join("\n")
    );
    let remain = budget.saturating_sub(summary.len());
    if remain > 128 {
        summary.push_str(truncate_utf8(text, remain));
    }
    summary
}

fn is_test_output(text: &str) -> bool {
    text.contains("test result:")
        || text.contains("Test Files")
        || text.contains("PASS ")
        || text.contains("FAIL ")
        || text.contains(" passed") && text.contains(" failed")
}

fn fold_test_output(text: &str, budget: usize) -> String {
    let mut kept: Vec<&str> = Vec::new();
    let mut folded_passed = 0usize;

    for line in text.lines() {
        let trimmed = line.trim();
        let is_passed_line = (trimmed.starts_with("test ") && trimmed.ends_with("... ok"))
            || trimmed.starts_with("✓ ")
            || trimmed.starts_with("✔ ")
            || trimmed.starts_with("PASS ");
        if is_passed_line {
            folded_passed += 1;
            continue;
        }
        kept.push(line);
    }

    let mut combined = String::new();
    if folded_passed > 0 {
        combined.push_str(&format!("[folded {folded_passed} passed test lines]\n"));
    }
    combined.push_str(&kept.join("\n"));
    if combined.len() > budget {
        head_tail_slice(&combined, budget)
    } else {
        combined
    }
}

fn is_compiler_output(text: &str) -> bool {
    text.contains("error[E") || text.contains("error TS") || text.contains("warning: ")
}

fn fold_compiler_output(text: &str, budget: usize) -> String {
    let mut kept: Vec<&str> = Vec::new();
    let mut seen_errors: HashMap<&str, usize> = HashMap::new();
    let mut deduped = 0usize;

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.contains("error[E") || trimmed.contains("error TS") {
            let count = seen_errors.entry(trimmed).or_insert(0);
            *count += 1;
            if *count > 2 {
                deduped += 1;
                continue;
            }
        }
        kept.push(line);
    }
    let mut combined = kept.join("\n");
    if deduped > 0 {
        combined.push_str(&format!(
            "\n[deduplicated {deduped} repeated compiler error lines]"
        ));
    }
    if combined.len() > budget {
        head_tail_slice(&combined, budget)
    } else {
        combined
    }
}

fn head_tail_slice(text: &str, budget: usize) -> String {
    if text.len() <= budget {
        return text.to_owned();
    }
    let head_budget = budget * 2 / 5;
    let tail_budget = budget.saturating_sub(head_budget).saturating_sub(64);
    let mut head = truncate_utf8(text, head_budget);
    if let Some(last_nl) = head.rfind('\n')
        && last_nl >= head.len() / 2
    {
        head = &head[..last_nl];
    }
    let mut tail = tail_utf8(text, tail_budget);
    if let Some(first_nl) = tail.find('\n')
        && first_nl <= tail.len() / 2
    {
        tail = &tail[first_nl + 1..];
    }
    let omitted = text.len().saturating_sub(head.len() + tail.len());
    format!("{head}\n... [omitted {omitted} bytes] ...\n{tail}")
}

pub fn compact_json_output(
    store: &mut RefStore,
    session_id: &str,
    raw: &str,
    max_bytes: usize,
) -> CompactResult {
    let raw_bytes = raw.len();
    let budget = max_bytes.max(512);
    if raw_bytes <= budget {
        return CompactResult {
            compacted: false,
            kind: "json-passthrough".to_owned(),
            text: raw.to_owned(),
            raw_bytes,
            compacted_bytes: raw_bytes,
            ref_id: None,
        };
    }

    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return compact_shell_output(store, session_id, raw, budget);
    };

    let schema = summarize_json_schema(&parsed, 0);
    let preview = prune_json_value(&parsed, 0);
    let preview_str = serde_json::to_string_pretty(&preview).unwrap_or_else(|_| "{}".to_owned());
    let ref_id = store.put(session_id, raw.to_owned());

    let mut body = format!("JSON Schema Summary:\n{schema}\n\nPruned Preview:\n");
    let remain = budget.saturating_sub(body.len());
    if preview_str.len() > remain {
        body.push_str(truncate_utf8(&preview_str, remain.max(256)));
        body.push_str("\n... [truncated]");
    } else {
        body.push_str(&preview_str);
    }

    let final_text = format!(
        "{body}\n\n[token-stride compacted JSON {raw_bytes}B -> {}B; full payload stored at {ref_id} — use stride_read_ref to inspect]",
        body.len()
    );
    CompactResult {
        compacted: true,
        kind: "json-summary".to_owned(),
        compacted_bytes: final_text.len(),
        text: final_text,
        raw_bytes,
        ref_id: Some(ref_id),
    }
}

fn summarize_json_schema(val: &Value, depth: usize) -> String {
    if depth >= 3 {
        return json_type_name(val).to_owned();
    }
    match val {
        Value::Object(map) => {
            let parts: Vec<String> = map
                .iter()
                .take(16)
                .map(|(k, v)| format!("{k}: {}", summarize_json_schema(v, depth + 1)))
                .collect();
            let suffix = if map.len() > 16 {
                format!(", ... +{} keys", map.len() - 16)
            } else {
                String::new()
            };
            format!("{{{}{suffix}}}", parts.join(", "))
        }
        Value::Array(arr) => {
            if let Some(first) = arr.first() {
                format!(
                    "Array<{}>[len={}]",
                    summarize_json_schema(first, depth + 1),
                    arr.len()
                )
            } else {
                "Array<empty>[len=0]".to_owned()
            }
        }
        _ => json_type_name(val).to_owned(),
    }
}

fn json_type_name(val: &Value) -> &'static str {
    match val {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn prune_json_value(val: &Value, depth: usize) -> Value {
    if depth >= 4 {
        return Value::String(format!("<{}>", json_type_name(val)));
    }
    match val {
        Value::String(s) if s.len() > 120 => {
            Value::String(format!("{}... ({}B)", truncate_utf8(s, 100), s.len()))
        }
        Value::Array(arr) => {
            let mut out: Vec<Value> = arr
                .iter()
                .take(4)
                .map(|v| prune_json_value(v, depth + 1))
                .collect();
            if arr.len() > 4 {
                out.push(Value::String(format!("... +{} more items", arr.len() - 4)));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map.iter().take(16) {
                if v.is_null() {
                    continue;
                }
                if let Value::String(s) = v
                    && s.is_empty()
                {
                    continue;
                }
                out.insert(k.clone(), prune_json_value(v, depth + 1));
            }
            if map.len() > 16 {
                out.insert(
                    "_omittedKeys".to_owned(),
                    Value::Number(serde_json::Number::from(map.len() - 16)),
                );
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn tail_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut start = s.len().saturating_sub(max_bytes);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_passed_tests_and_stores_lossless_ref() {
        let mut store = RefStore::new();
        let mut log = String::new();
        for i in 0..200 {
            log.push_str(&format!("test suite::case_{i} ... ok\n"));
        }
        log.push_str("test suite::failing_case ... FAILED\n");
        log.push_str("assertion `left == right` failed\n  left: 1\n right: 2\n");
        log.push_str("test result: FAILED. 200 passed; 1 failed;\n");

        let res = compact_shell_output(&mut store, "s1", &log, 1024);
        assert!(res.compacted);
        assert!(res.text.contains("folded 200 passed test lines"));
        assert!(res.text.contains("failing_case ... FAILED"));
        let ref_id = res.ref_id.expect("ref_id present");

        let page = store.read("s1", &ref_id, 1, 5, Some("failing_case"));
        assert!(page.found);
        assert_eq!(page.returned_lines, 1);
        assert!(page.text.contains("failing_case"));
    }

    #[test]
    fn summarizes_large_json_payload() {
        let mut store = RefStore::new();
        let items: Vec<Value> = (0..100)
            .map(|i| {
                serde_json::json!({
                    "id": i,
                    "title": format!("Issue item number {i}"),
                    "body": "x".repeat(250),
                    "empty": "",
                    "unused": null
                })
            })
            .collect();
        let raw = serde_json::to_string(&items).expect("serialize");
        let res = compact_json_output(&mut store, "s1", &raw, 1500);
        assert!(res.compacted);
        assert!(res.compacted_bytes < res.raw_bytes / 5);
        assert!(res.text.contains("Array<"));
        assert!(res.ref_id.is_some());
    }

    #[test]
    fn preserves_windows_crlf_and_collapses_progress_cr() {
        let mut store = RefStore::new();
        let win_out = "第一行：构建开始\r\n第二行：编译通过\r\n第三行：全部完成\r\n";
        let res = compact_shell_output(&mut store, "s1", win_out, 4096);
        assert!(!res.compacted);
        assert!(res.text.contains("第一行：构建开始"));
        assert!(res.text.contains("第二行：编译通过"));
        assert!(res.text.contains("第三行：全部完成"));
        assert!(!res.text.contains("repeated"));

        let progress = "downloading 10%\rdownloading 55%\rdownloading 100%\r\ndone\r\n";
        let cleaned = clean_terminal_text(progress);
        assert_eq!(cleaned, "downloading 100%\ndone\n");
    }

    #[test]
    fn head_tail_aligns_cjk_line_boundaries() {
        let lines: Vec<String> = (0..120)
            .map(|i| format!("中文日志行_{i:03}：处理用户请求并生成报告内容"))
            .collect();
        let big = lines.join("\n");
        let sliced = head_tail_slice(&big, 600);
        assert!(!sliced.contains('\u{FFFD}'));
        let parts: Vec<&str> = sliced.split("\n... [omitted ").collect();
        assert_eq!(parts.len(), 2);
        let head_last = parts[0].lines().last().unwrap_or("");
        assert!(
            head_last.starts_with("中文日志行_")
                && head_last.ends_with("处理用户请求并生成报告内容"),
            "head should end on a full line, got: {head_last}"
        );
        let tail_after = parts[1].split_once("] ...\n").map(|(_, t)| t).unwrap_or("");
        let tail_first = tail_after.lines().next().unwrap_or("");
        assert!(
            tail_first.starts_with("中文日志行_")
                && tail_first.ends_with("处理用户请求并生成报告内容"),
            "tail should start on a full line, got: {tail_first}"
        );
    }
}
