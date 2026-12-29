use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

const MAX_INDEX_FILES: usize = 4096;
const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SEARCH_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
const CACHE_TTL: Duration = Duration::from_secs(5);
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "coverage",
    ".venv",
    "__pycache__",
    ".dsh-ops",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedFile {
    pub rel_path: String,
    pub bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug)]
struct CachedScan {
    scanned_at: Instant,
    files: Vec<IndexedFile>,
}

#[derive(Debug, Default)]
pub struct WorkspaceIndexCache {
    roots: HashMap<String, CachedScan>,
    order: VecDeque<String>,
}

impl WorkspaceIndexCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn scan(
        &mut self,
        workspace_root: &Path,
        force_refresh: bool,
    ) -> Result<Vec<IndexedFile>, String> {
        let canonical_root = fs::canonicalize(workspace_root)
            .map_err(|e| format!("workspace root inaccessible: {e}"))?;
        let key = canonical_root.to_string_lossy().into_owned();
        if !force_refresh
            && let Some(cached) = self.roots.get(&key)
            && cached.scanned_at.elapsed() < CACHE_TTL
        {
            return Ok(cached.files.clone());
        }

        let mut files = Vec::new();
        walk_dir(&canonical_root, &canonical_root, &mut files);
        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

        if !self.roots.contains_key(&key) {
            while self.roots.len() >= 8 {
                if let Some(oldest) = self.order.pop_front() {
                    self.roots.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(key.clone());
        }
        self.roots.insert(
            key,
            CachedScan {
                scanned_at: Instant::now(),
                files: files.clone(),
            },
        );
        Ok(files)
    }

    pub fn invalidate(&mut self, workspace_root: &Path) {
        if let Ok(canonical) = fs::canonicalize(workspace_root) {
            let key = canonical.to_string_lossy().into_owned();
            self.roots.remove(&key);
            self.order.retain(|k| k != &key);
        }
    }

    pub fn clear(&mut self) {
        self.roots.clear();
        self.order.clear();
    }
}

pub fn is_credential_path(rel_path: &str) -> bool {
    let lower = rel_path.replace('\\', "/").to_ascii_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);
    if lower.contains("/.aws/")
        || lower.starts_with(".aws/")
        || lower.contains("/.ssh/")
        || lower.starts_with(".ssh/")
    {
        return true;
    }
    file_name == ".env"
        || file_name.starts_with(".env.")
        || file_name == ".npmrc"
        || file_name == ".netrc"
        || file_name == ".pypirc"
        || file_name == ".git-credentials"
        || file_name == "kubeconfig"
        || file_name.ends_with(".pem")
        || file_name.ends_with(".key")
        || file_name.ends_with(".pfx")
        || file_name.ends_with(".p12")
        || file_name.ends_with(".jks")
        || file_name == "id_rsa"
        || file_name == "id_ed25519"
        || file_name == "credentials.json"
        || file_name == "secrets.json"
}

/// Checks every path component under `canonical_root` with `symlink_metadata` so neither leaf nor
/// ancestor directory symlinks can be silently traversed.
fn ensure_no_symlink_components(canonical_root: &Path, candidate: &Path) -> Result<(), String> {
    let Ok(rel) = candidate.strip_prefix(canonical_root) else {
        return Ok(());
    };
    let mut cur = canonical_root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        if let Ok(meta) = fs::symlink_metadata(&cur)
            && meta.file_type().is_symlink()
        {
            return Err(format!(
                "POLICY_DENIED: symlink component rejected: {}",
                rel.to_string_lossy()
            ));
        }
    }
    Ok(())
}

/// Resolves a workspace-relative path safely without following symlinks outside or inside the workspace root.
pub fn resolve_safe_path(
    workspace_root: &Path,
    rel_or_abs: &str,
) -> Result<(PathBuf, String), String> {
    if rel_or_abs.is_empty() || rel_or_abs.contains('\0') {
        return Err("INVALID_PATH: path cannot be empty or contain null bytes".to_owned());
    }
    let canonical_root =
        fs::canonicalize(workspace_root).map_err(|e| format!("INVALID_WORKSPACE: {e}"))?;
    let input = Path::new(rel_or_abs);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        for comp in input.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(format!(
                    "POLICY_DENIED: path traversal rejected: {rel_or_abs}"
                ));
            }
        }
        canonical_root.join(input)
    };

    ensure_no_symlink_components(&canonical_root, &candidate)?;
    if let Ok(meta) = fs::symlink_metadata(&candidate)
        && meta.file_type().is_symlink()
    {
        return Err(format!(
            "POLICY_DENIED: symlink target rejected: {rel_or_abs}"
        ));
    }

    let canonical_target =
        fs::canonicalize(&candidate).map_err(|e| format!("NOT_FOUND: {rel_or_abs} ({e})"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(format!(
            "POLICY_DENIED: path escapes workspace root: {rel_or_abs}"
        ));
    }

    let rel = canonical_target
        .strip_prefix(&canonical_root)
        .unwrap_or(&canonical_target)
        .to_string_lossy()
        .replace('\\', "/");

    if is_credential_path(&rel) || is_credential_path(&canonical_target.to_string_lossy()) {
        return Err("CREDENTIAL_DENIED: reading or writing credential files is blocked".to_owned());
    }

    Ok((canonical_target, rel))
}

pub fn read_safe_utf8(workspace_root: &Path, rel_or_abs: &str) -> Result<(String, String), String> {
    let (full, rel) = resolve_safe_path(workspace_root, rel_or_abs)?;
    let meta = fs::metadata(&full).map_err(|e| format!("IO_ERROR: {e}"))?;
    if meta.is_dir() {
        return Err(format!("IS_DIRECTORY: {rel} is a directory"));
    }
    if meta.len() > MAX_READ_BYTES {
        return Err(format!(
            "FILE_TOO_LARGE: {rel} exceeds {MAX_READ_BYTES} bytes"
        ));
    }
    let content =
        fs::read_to_string(&full).map_err(|e| format!("ERR_INVALID_ENCODING: {rel} ({e})"))?;
    Ok((rel, content))
}

/// Zero-allocation ASCII case-insensitive substring check.
fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if haystack.len() < needle_lower.len() {
        return false;
    }
    haystack.windows(needle_lower.len()).any(|win| {
        win.iter()
            .zip(needle_lower)
            .all(|(&a, &b)| a.to_ascii_lowercase() == b)
    })
}

pub fn search_files(
    cache: &mut WorkspaceIndexCache,
    workspace_root: &Path,
    query: &str,
    sub_path: Option<&str>,
    max_hits: usize,
) -> Result<Vec<SearchHit>, String> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let canonical_root =
        fs::canonicalize(workspace_root).map_err(|e| format!("INVALID_WORKSPACE: {e}"))?;
    let files = cache.scan(&canonical_root, false)?;
    let prefix = sub_path
        .map(|s| s.trim_matches('/').replace('\\', "/"))
        .unwrap_or_default();
    let needle_lower = query.to_ascii_lowercase();
    let needle_bytes = needle_lower.as_bytes();
    let limit = max_hits.clamp(1, 200);
    let mut hits = Vec::new();
    let mut scanned_bytes: u64 = 0;

    for f in files {
        if !prefix.is_empty() && !f.rel_path.starts_with(&prefix) {
            continue;
        }
        if f.bytes > MAX_READ_BYTES || is_credential_path(&f.rel_path) {
            continue;
        }
        if scanned_bytes.saturating_add(f.bytes) > MAX_SEARCH_TOTAL_BYTES {
            break;
        }
        let full = canonical_root.join(&f.rel_path);
        if ensure_no_symlink_components(&canonical_root, &full).is_err() {
            continue;
        }
        let Ok(content) = fs::read_to_string(&full) else {
            continue;
        };
        scanned_bytes = scanned_bytes.saturating_add(content.len() as u64);
        for (idx, line) in content.lines().enumerate() {
            if contains_ascii_icase(line.as_bytes(), needle_bytes) {
                hits.push(SearchHit {
                    path: f.rel_path.clone(),
                    line: idx + 1,
                    text: line.trim().chars().take(180).collect(),
                });
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}

fn walk_dir(root: &Path, current: &Path, out: &mut Vec<IndexedFile>) {
    if out.len() >= MAX_INDEX_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(current) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_INDEX_FILES {
            return;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() {
            if file_name.starts_with('.') || SKIP_DIRS.contains(&file_name.as_str()) {
                continue;
            }
            walk_dir(root, &path, out);
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            if is_credential_path(&rel) || is_credential_path(&path.to_string_lossy()) {
                continue;
            }
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push(IndexedFile {
                rel_path: rel,
                bytes: meta.len(),
                modified_ms,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_credential_paths_and_parent_traversal() {
        assert!(is_credential_path(".env"));
        assert!(is_credential_path("config/.env.production"));
        assert!(is_credential_path(".npmrc"));
        assert!(is_credential_path(".aws/credentials"));
        assert!(is_credential_path("keys/server.pem"));
        assert!(is_credential_path("certs/client.p12"));
        assert!(!is_credential_path("src/env_config.ts"));

        let tmp = std::env::temp_dir();
        let err = resolve_safe_path(&tmp, "../secret.txt").expect_err("traversal blocked");
        assert!(err.contains("POLICY_DENIED"));

        assert!(is_credential_path(r"C:\Users\alice\.aws\config"));
        assert!(is_credential_path("/home/alice/.ssh/config"));
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../target")
            .join(format!("stride-cred-root-{}", std::process::id()));
        let sub_root = base.join("nested");
        std::fs::create_dir_all(&sub_root).expect("create temp dir");
        let cred_file = sub_root.join("credentials.json");
        std::fs::write(&cred_file, "{}\n").expect("write temp credential");
        let full_err =
            resolve_safe_path(&sub_root, "credentials.json").expect_err("credential blocked");
        let _ = std::fs::remove_dir_all(&base);
        assert!(full_err.contains("CREDENTIAL_DENIED"));
    }
}
