use crate::ast::read_symbols;
use crate::fnv1a_hex;
use crate::index::{WorkspaceIndexCache, read_safe_utf8, resolve_safe_path};
use crate::recover::{nearest_paths, nearest_text_snippet};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Process-wide monotonic suffix keeping concurrent temp-file names unique.
static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchReadRequest {
    pub path: String,
    pub symbols: Option<Vec<String>>,
    pub offset_line: Option<usize>,
    pub limit_lines: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchReadItemResult {
    pub path: String,
    pub ok: bool,
    pub revision: Option<String>,
    pub content: Option<String>,
    pub error: Option<String>,
    pub suggestions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchReadResponse {
    pub items: Vec<BatchReadItemResult>,
    pub total_bytes: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEditOp {
    pub path: String,
    pub old_text: String,
    pub new_text: String,
    pub expected_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEditReceipt {
    pub path: String,
    pub revision_before: String,
    pub revision_after: String,
    pub bytes_delta: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEditResponse {
    pub ok: bool,
    pub effect_state: String,
    pub applied_files: usize,
    pub receipts: Vec<BatchEditReceipt>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub retryable: bool,
    pub recovery_hint: Option<String>,
    pub suggestions: Vec<String>,
}

pub fn execute_batch_read(
    cache: &mut WorkspaceIndexCache,
    workspace_root: &Path,
    requests: &[BatchReadRequest],
    max_total_bytes: usize,
) -> BatchReadResponse {
    let budget = max_total_bytes.clamp(1024, 256 * 1024);
    let mut items = Vec::with_capacity(requests.len().min(32));
    let mut total_bytes = 0usize;
    let mut truncated = false;

    for req in requests.iter().take(32) {
        if total_bytes >= budget {
            truncated = true;
            break;
        }
        match read_safe_utf8(workspace_root, &req.path) {
            Ok((rel, content)) => {
                let revision = fnv1a_hex(content.as_bytes());
                let body = if let Some(syms) = &req.symbols
                    && !syms.is_empty()
                {
                    let res = read_symbols(&rel, &content, syms);
                    let mut out = String::new();
                    for f in &res.found {
                        out.push_str(&format!(
                            "// {} {} (L{}-{})\n{}\n",
                            f.kind, f.name, f.start_line, f.end_line, f.code
                        ));
                    }
                    if !res.missing.is_empty() {
                        out.push_str(&format!("// missing symbols: {}\n", res.missing.join(", ")));
                    }
                    out
                } else {
                    let lines: Vec<&str> = content.lines().collect();
                    let start = req
                        .offset_line
                        .unwrap_or(1)
                        .saturating_sub(1)
                        .min(lines.len());
                    let limit = req.limit_lines.unwrap_or(120).clamp(1, 500);
                    let end = start.saturating_add(limit).min(lines.len());
                    let mut out = String::new();
                    for (i, line) in lines[start..end].iter().enumerate() {
                        out.push_str(&format!("{} | {line}\n", start + i + 1));
                    }
                    out
                };

                total_bytes = total_bytes.saturating_add(body.len());
                items.push(BatchReadItemResult {
                    path: rel,
                    ok: true,
                    revision: Some(revision),
                    content: Some(body),
                    error: None,
                    suggestions: Vec::new(),
                });
            }
            Err(err) => {
                let suggestions = if err.starts_with("NOT_FOUND") {
                    nearest_paths(cache, workspace_root, &req.path, 3)
                } else {
                    Vec::new()
                };
                items.push(BatchReadItemResult {
                    path: req.path.clone(),
                    ok: false,
                    revision: None,
                    content: None,
                    error: Some(err),
                    suggestions,
                });
            }
        }
    }

    BatchReadResponse {
        items,
        total_bytes,
        truncated,
    }
}

/// Write `bytes` to a uniquely named sibling temp file, fsync it, then atomically rename it over `full_path`.
/// Only the creator of a temp file cleans it up, so concurrent writers never delete each other's files.
fn write_atomic_bytes(
    parent: &Path,
    full_path: &Path,
    rel_path: &str,
    bytes: &[u8],
) -> Result<(), (&'static str, String)> {
    let pid = std::process::id();
    let rel_hash = fnv1a_hex(rel_path.as_bytes());
    let mut opened = None;

    for _ in 0..3 {
        let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = parent.join(format!(".stride-tmp-{pid}-{seq}-{rel_hash}.tmp"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&tmp_path) {
            Ok(file) => {
                opened = Some((tmp_path, file));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err((
                    "WRITE_FAILED",
                    format!("Failed writing temp file for {rel_path}: {e}"),
                ));
            }
        }
    }

    let Some((tmp_path, mut file)) = opened else {
        return Err((
            "WRITE_FAILED",
            format!(
                "Failed writing temp file for {rel_path}: 3 temporary-name attempts collided with existing files"
            ),
        ));
    };

    let write_result = file.write_all(bytes).and_then(|()| file.sync_all());
    // Close the handle before cleanup/rename so Windows does not hold the temp file open.
    drop(file);
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err((
            "WRITE_FAILED",
            format!("Failed writing temp file for {rel_path}: {e}"),
        ));
    }
    if let Err(e) = fs::rename(&tmp_path, full_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err((
            "RENAME_FAILED",
            format!("Failed committing {rel_path}: {e}"),
        ));
    }
    Ok(())
}

/// Preflights ALL edits across ALL files before writing a single byte; on any failure, zero writes occur.
pub fn execute_batch_edit(
    cache: &mut WorkspaceIndexCache,
    workspace_root: &Path,
    read_only: bool,
    edits: &[BatchEditOp],
) -> BatchEditResponse {
    if read_only {
        return fail_edit(
            "POLICY_DENIED",
            "Session sandbox policy is read-only; batch_edit refused with zero writes.",
            false,
            None,
            Vec::new(),
        );
    }
    if edits.is_empty() {
        return fail_edit(
            "INVALID_ARGUMENT",
            "edits array cannot be empty.",
            false,
            None,
            Vec::new(),
        );
    }
    if edits.len() > 64 {
        return fail_edit(
            "INVALID_ARGUMENT",
            "Maximum 64 edits per batch_edit call.",
            false,
            None,
            Vec::new(),
        );
    }

    struct StagedFile {
        full_path: PathBuf,
        rel_path: String,
        original_rev: String,
        original_len: usize,
        working_text: String,
    }

    let mut staged: BTreeMap<String, StagedFile> = BTreeMap::new();

    // Phase 1: Full Preflight (validate paths, revisions, and unique matches in memory)
    for op in edits {
        if op.old_text.is_empty() {
            return fail_edit(
                "INVALID_ARGUMENT",
                &format!("oldText cannot be empty for {}", op.path),
                false,
                None,
                Vec::new(),
            );
        }
        let (full_path, rel_path) = match resolve_safe_path(workspace_root, &op.path) {
            Ok(pair) => pair,
            Err(err) => {
                let suggestions = if err.starts_with("NOT_FOUND") {
                    nearest_paths(cache, workspace_root, &op.path, 3)
                } else {
                    Vec::new()
                };
                return fail_edit(
                    "PATH_ERROR",
                    &err,
                    !suggestions.is_empty(),
                    None,
                    suggestions,
                );
            }
        };

        if !staged.contains_key(&rel_path) {
            let content = match fs::read_to_string(&full_path) {
                Ok(c) => c,
                Err(e) => {
                    return fail_edit(
                        "IO_ERROR",
                        &format!("Failed reading {rel_path}: {e}"),
                        false,
                        None,
                        Vec::new(),
                    );
                }
            };
            let rev = fnv1a_hex(content.as_bytes());
            staged.insert(
                rel_path.clone(),
                StagedFile {
                    full_path,
                    rel_path: rel_path.clone(),
                    original_rev: rev,
                    original_len: content.len(),
                    working_text: content,
                },
            );
        }

        let Some(entry) = staged.get_mut(&rel_path) else {
            return fail_edit(
                "INTERNAL_ERROR",
                "staged entry missing",
                false,
                None,
                Vec::new(),
            );
        };

        if let Some(expected) = &op.expected_revision
            && expected != &entry.original_rev
        {
            return fail_edit(
                "REVISION_CONFLICT",
                &format!(
                    "{rel_path} changed (expected {expected}, current {}). Zero writes applied.",
                    entry.original_rev
                ),
                true,
                Some(format!(
                    "Re-read {rel_path} or resubmit with expectedRevision=\"{}\".",
                    entry.original_rev
                )),
                Vec::new(),
            );
        }

        let match_count = entry.working_text.matches(&op.old_text).count();
        if match_count == 0 {
            let snippet = nearest_text_snippet(&entry.working_text, &op.old_text);
            let hint = snippet.map(|s| {
                format!(
                    "Closest lines in {rel_path} (revision={}):\n{s}",
                    entry.original_rev
                )
            });
            return fail_edit(
                "MATCH_NOT_FOUND",
                &format!("oldText not found in {rel_path}. Zero writes applied."),
                true,
                hint,
                Vec::new(),
            );
        }
        if match_count > 1 {
            return fail_edit(
                "AMBIGUOUS_MATCH",
                &format!(
                    "oldText matched {match_count} locations in {rel_path}; include more surrounding context. Zero writes applied."
                ),
                true,
                None,
                Vec::new(),
            );
        }

        entry.working_text = entry.working_text.replacen(&op.old_text, &op.new_text, 1);
    }

    // Phase 2: Atomic Temp-File + Rename Commit (with TOCTOU symlink re-check & honest partial reporting)
    let mut receipts = Vec::with_capacity(staged.len());
    for (_, entry) in staged {
        if let Ok(meta) = fs::symlink_metadata(&entry.full_path)
            && meta.file_type().is_symlink()
        {
            if !receipts.is_empty() {
                cache.invalidate(workspace_root);
            }
            return fail_edit_with_receipts(
                "POLICY_DENIED",
                &format!(
                    "Target {} became a symlink before commit; aborted.",
                    entry.rel_path
                ),
                false,
                None,
                Vec::new(),
                receipts,
            );
        }

        let new_rev = fnv1a_hex(entry.working_text.as_bytes());
        let parent = entry.full_path.parent().unwrap_or(workspace_root);
        if let Err((code, message)) = write_atomic_bytes(
            parent,
            &entry.full_path,
            &entry.rel_path,
            entry.working_text.as_bytes(),
        ) {
            if !receipts.is_empty() {
                cache.invalidate(workspace_root);
            }
            return fail_edit_with_receipts(code, &message, false, None, Vec::new(), receipts);
        }

        let delta = (entry.working_text.len() as i64) - (entry.original_len as i64);
        receipts.push(BatchEditReceipt {
            path: entry.rel_path,
            revision_before: entry.original_rev,
            revision_after: new_rev,
            bytes_delta: delta,
        });
    }

    cache.invalidate(workspace_root);
    BatchEditResponse {
        ok: true,
        effect_state: "committed".to_owned(),
        applied_files: receipts.len(),
        receipts,
        error_code: None,
        error_message: None,
        retryable: false,
        recovery_hint: None,
        suggestions: Vec::new(),
    }
}

fn fail_edit(
    code: &str,
    message: &str,
    retryable: bool,
    recovery_hint: Option<String>,
    suggestions: Vec<String>,
) -> BatchEditResponse {
    fail_edit_with_receipts(
        code,
        message,
        retryable,
        recovery_hint,
        suggestions,
        Vec::new(),
    )
}

fn fail_edit_with_receipts(
    code: &str,
    message: &str,
    retryable: bool,
    recovery_hint: Option<String>,
    suggestions: Vec<String>,
    receipts: Vec<BatchEditReceipt>,
) -> BatchEditResponse {
    let applied_files = receipts.len();
    let effect_state = if applied_files > 0 { "partial" } else { "none" };
    BatchEditResponse {
        ok: false,
        effect_state: effect_state.to_owned(),
        applied_files,
        receipts,
        error_code: Some(code.to_owned()),
        error_message: Some(message.to_owned()),
        retryable,
        recovery_hint,
        suggestions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Barrier, Mutex, MutexGuard};

    // Serializes tests that inspect TMP_FILE_SEQ so exact sequence assertions stay deterministic.
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn test_guard() -> MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn unique_test_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target");
        base.join(format!(
            "stride-batch-test-{label}-{}-{nanos}",
            std::process::id()
        ))
    }

    fn temp_leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .expect("read test dir")
            .map(|entry| {
                entry
                    .expect("read dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.starts_with(".stride-tmp-"))
            .collect()
    }

    fn assert_no_temp_leftovers(dir: &Path) {
        let leftovers = temp_leftovers(dir);
        assert!(leftovers.is_empty(), "temp file leftovers: {leftovers:?}");
    }

    fn concurrent_payload(thread: usize) -> String {
        let mut payload = format!("<<<STRIDE-BATCH-START-{thread}>>>\n");
        for line in 0..400 {
            payload.push_str(&format!(
                "thread-{thread}-line-{line:03}-{}\n",
                "0123456789abcdef".repeat(5)
            ));
        }
        payload.push_str(&format!("<<<STRIDE-BATCH-END-{thread}>>>\n"));
        payload
    }

    #[test]
    fn preflights_all_edits_atomically_and_recovers_on_mismatch() {
        let _guard = test_guard();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target");
        let dir = base.join(format!("stride-batch-test-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("mkdir");
        let f1 = dir.join("a.ts");
        let f2 = dir.join("b.ts");
        fs::write(&f1, "export const A = 1;\nexport const A2 = 2;\n").expect("write a");
        fs::write(&f2, "export const B = 10;\n").expect("write b");

        let mut cache = WorkspaceIndexCache::new();
        // Second edit fails -> first file must remain untouched!
        let fail = execute_batch_edit(
            &mut cache,
            &dir,
            false,
            &[
                BatchEditOp {
                    path: "a.ts".into(),
                    old_text: "A = 1".into(),
                    new_text: "A = 2".into(),
                    expected_revision: None,
                },
                BatchEditOp {
                    path: "b.ts".into(),
                    old_text: "B = 999".into(),
                    new_text: "B = 20".into(),
                    expected_revision: None,
                },
            ],
        );
        assert!(!fail.ok);
        assert_eq!(fail.error_code.as_deref(), Some("MATCH_NOT_FOUND"));
        assert!(
            fail.recovery_hint
                .as_deref()
                .unwrap_or("")
                .contains("B = 10")
        );
        assert_eq!(
            fs::read_to_string(&f1).expect("read a"),
            "export const A = 1;\nexport const A2 = 2;\n"
        );

        // Now both valid -> atomic apply succeeds
        let ok = execute_batch_edit(
            &mut cache,
            &dir,
            false,
            &[
                BatchEditOp {
                    path: "a.ts".into(),
                    old_text: "A = 1".into(),
                    new_text: "A = 2".into(),
                    expected_revision: None,
                },
                BatchEditOp {
                    path: "b.ts".into(),
                    old_text: "B = 10".into(),
                    new_text: "B = 20".into(),
                    expected_revision: None,
                },
            ],
        );
        assert!(ok.ok);
        assert_eq!(ok.applied_files, 2);
        assert_eq!(
            fs::read_to_string(&f1).expect("read a"),
            "export const A = 2;\nexport const A2 = 2;\n"
        );
        assert_eq!(
            fs::read_to_string(&f2).expect("read b"),
            "export const B = 20;\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_batch_edits_share_no_temp_file_and_leave_complete_content() {
        let _guard = test_guard();
        let dir = unique_test_dir("concurrent");
        fs::create_dir_all(&dir).expect("mkdir");

        let anchors: Vec<String> = (0..4)
            .map(|i| format!("const ANCHOR_{i}: &str = \"slot-{i}\";\n"))
            .collect();
        let payloads: Vec<String> = (0..4).map(concurrent_payload).collect();
        let initial = anchors.concat();
        let target = dir.join("shared.ts");
        fs::write(&target, &initial).expect("write initial");

        // All four threads use the same pid and rel_path; only the atomic sequence differs.
        let barrier = Barrier::new(4);
        let responses = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|i| {
                    let barrier = &barrier;
                    let dir = dir.as_path();
                    let anchor = &anchors[i];
                    let payload = &payloads[i];
                    scope.spawn(move || {
                        let mut cache = WorkspaceIndexCache::new();
                        barrier.wait();
                        execute_batch_edit(
                            &mut cache,
                            dir,
                            false,
                            &[BatchEditOp {
                                path: "shared.ts".into(),
                                old_text: anchor.clone(),
                                new_text: payload.clone(),
                                expected_revision: None,
                            }],
                        )
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().expect("batch edit thread panicked"))
                .collect::<Vec<_>>()
        });

        for (i, response) in responses.iter().enumerate() {
            assert!(
                response.ok,
                "thread {i} failed: code={:?} message={:?}",
                response.error_code, response.error_message
            );
            assert_eq!(response.effect_state, "committed");
            assert_eq!(response.applied_files, 1);
            assert_eq!(response.receipts.len(), 1);
            assert_eq!(response.receipts[0].path, "shared.ts");
            assert!(!response.retryable);
        }

        let final_text = fs::read_to_string(&target).expect("read final");
        // Concurrent read-modify-write may lose an update, but every surviving file must be a
        // whole version: each slot is either its untouched anchor or its complete payload.
        let mut legal_forms = vec![String::new()];
        for i in 0..4 {
            let mut expanded = Vec::with_capacity(legal_forms.len() * 2);
            for prefix in &legal_forms {
                expanded.push(format!("{prefix}{}", anchors[i]));
                expanded.push(format!("{prefix}{}", payloads[i]));
            }
            legal_forms = expanded;
        }
        assert_ne!(final_text, initial, "at least one edit must be present");
        assert!(
            legal_forms.contains(&final_text),
            "final content is not exactly composed of whole anchor/payload blocks"
        );
        for (i, payload) in payloads.iter().enumerate() {
            let start_marker = format!("<<<STRIDE-BATCH-START-{i}>>>");
            let end_marker = format!("<<<STRIDE-BATCH-END-{i}>>>");
            let starts = final_text.matches(&start_marker).count();
            let ends = final_text.matches(&end_marker).count();
            assert!(
                starts <= 1 && starts == ends,
                "unbalanced markers for payload {i}"
            );
            if starts == 1 {
                let payload = payload.as_str();
                assert_eq!(
                    final_text.matches(payload).count(),
                    1,
                    "payload {i} is missing its complete contents"
                );
                let pos = final_text.find(payload).expect("located full payload");
                assert_eq!(&final_text[pos..pos + payload.len()], payload);
            }
        }
        assert_no_temp_leftovers(&dir);
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn write_atomic_bytes_retries_only_when_sequence_name_already_exists() {
        let _guard = test_guard();
        let dir = unique_test_dir("retry");
        fs::create_dir_all(&dir).expect("mkdir");

        let rel_path = "retry.ts";
        let next_seq = TMP_FILE_SEQ.load(Ordering::Relaxed);
        let occupied_name = format!(
            ".stride-tmp-{}-{next_seq}-{}.tmp",
            std::process::id(),
            fnv1a_hex(rel_path.as_bytes())
        );
        let occupied = dir.join(&occupied_name);
        fs::write(&occupied, b"other writer's temp").expect("preoccupy temp name");

        let full_path = dir.join(rel_path);
        let result = write_atomic_bytes(&dir, &full_path, rel_path, b"atomic payload");
        assert!(result.is_ok(), "expected retry to succeed: {result:?}");
        assert_eq!(TMP_FILE_SEQ.load(Ordering::Relaxed), next_seq + 2);
        assert_eq!(
            fs::read(&full_path).expect("read target"),
            b"atomic payload"
        );
        assert_eq!(
            fs::read(&occupied).expect("read occupied temp"),
            b"other writer's temp",
            "a foreign temp file must never be removed"
        );
        assert_eq!(
            temp_leftovers(&dir),
            vec![occupied_name],
            "only the pre-existing temp file may remain"
        );
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn write_atomic_bytes_cleans_temp_after_rename_failure() {
        let _guard = test_guard();
        let dir = unique_test_dir("rename-fail");
        fs::create_dir_all(&dir).expect("mkdir");
        let target_dir = dir.join("occupied-by-directory");
        fs::create_dir_all(&target_dir).expect("mkdir target directory");

        let err = write_atomic_bytes(&dir, &target_dir, "occupied-by-directory", b"payload")
            .expect_err("renaming a file over a directory must fail");
        assert_eq!(err.0, "RENAME_FAILED");
        assert!(
            err.1.contains("occupied-by-directory"),
            "message: {}",
            err.1
        );
        assert!(target_dir.is_dir());
        assert_no_temp_leftovers(&dir);
        fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn write_atomic_bytes_cleans_temp_after_write_open_failure() {
        let _guard = test_guard();
        let dir = unique_test_dir("open-fail");
        fs::create_dir_all(&dir).expect("mkdir");
        let missing_parent = dir.join("missing-parent");
        let full_path = missing_parent.join("file.ts");
        let before = TMP_FILE_SEQ.load(Ordering::Relaxed);

        let err = write_atomic_bytes(
            &missing_parent,
            &full_path,
            "missing-parent/file.ts",
            b"payload",
        )
        .expect_err("missing parent directory must fail the open");
        assert_eq!(err.0, "WRITE_FAILED");
        assert!(
            err.1.contains("missing-parent/file.ts"),
            "message: {}",
            err.1
        );
        assert_eq!(
            TMP_FILE_SEQ.load(Ordering::Relaxed),
            before + 1,
            "non-AlreadyExists open errors must not consume retry attempts"
        );
        assert!(!missing_parent.exists());
        assert_no_temp_leftovers(&dir);
        fs::remove_dir_all(&dir).expect("cleanup");
    }
}
