use crate::index::WorkspaceIndexCache;
use std::path::Path;

/// Suggest up to `max_results` closest existing workspace paths for a misspelled or missing path.
pub fn nearest_paths(
    cache: &mut WorkspaceIndexCache,
    workspace_root: &Path,
    missing_path: &str,
    max_results: usize,
) -> Vec<String> {
    let Ok(files) = cache.scan(workspace_root, false) else {
        return Vec::new();
    };
    let needle = missing_path.replace('\\', "/").to_ascii_lowercase();
    let needle_base = needle.rsplit('/').next().unwrap_or(&needle);

    let mut scored: Vec<(usize, String)> = files
        .into_iter()
        .map(|f| {
            let cand_lower = f.rel_path.to_ascii_lowercase();
            let cand_base = cand_lower.rsplit('/').next().unwrap_or(&cand_lower);
            let full_dist = levenshtein(&needle, &cand_lower);
            let base_dist = levenshtein(needle_base, cand_base);
            // Prioritize exact/near basename matches.
            let score = base_dist.saturating_mul(2).min(full_dist);
            (score, f.rel_path)
        })
        .collect();

    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    scored
        .into_iter()
        .take(max_results.clamp(1, 5))
        .filter(|(score, _)| *score <= 12)
        .map(|(_, path)| path)
        .collect()
}

/// Find the closest matching line window when an edit's `oldText` failed exact match.
pub fn nearest_text_snippet(content: &str, old_text: &str) -> Option<String> {
    let file_lines: Vec<&str> = content.lines().collect();
    if file_lines.is_empty() {
        return None;
    }
    let anchor = old_text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())?
        .to_ascii_lowercase();

    let mut best_idx = 0usize;
    let mut best_score = usize::MAX;
    for (idx, line) in file_lines.iter().enumerate() {
        let cand = line.trim().to_ascii_lowercase();
        if cand.is_empty() {
            continue;
        }
        let dist = if cand.contains(&anchor) || anchor.contains(&cand) {
            0
        } else {
            levenshtein(&anchor, &cand)
        };
        if dist < best_score {
            best_score = dist;
            best_idx = idx;
            if dist == 0 {
                break;
            }
        }
    }

    let start = best_idx.saturating_sub(2);
    let end = (best_idx + 6).min(file_lines.len());
    let mut out = String::new();
    for (offset, line) in file_lines[start..end].iter().enumerate() {
        out.push_str(&format!("{} | {line}\n", start + offset + 1));
    }
    Some(out)
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a_chars: Vec<char> = a.chars().take(96).collect();
    let b_chars: Vec<char> = b.chars().take(96).collect();
    if a_chars.is_empty() {
        return b_chars.len();
    }
    if b_chars.is_empty() {
        return a_chars.len();
    }
    let mut prev: Vec<usize> = (0..=b_chars.len()).collect();
    let mut curr = vec![0usize; b_chars.len() + 1];

    for (i, &ac) in a_chars.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &bc) in b_chars.iter().enumerate() {
            let cost = usize::from(ac != bc);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b_chars.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locates_nearest_snippet_for_whitespace_or_typo_drift() {
        let content = "line1\nexport function calcTotal(a: number) {\n  return a + 1\n}\nline5\n";
        let snippet = nearest_text_snippet(content, "export function calcTota(a: number) {")
            .expect("snippet found");
        assert!(snippet.contains("2 | export function calcTotal(a: number) {"));
    }
}
