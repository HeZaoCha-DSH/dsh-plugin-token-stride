//! Fast, zero-unsafe structural outline & symbol extractor for TS/JS, Rust, Python, Go, and JSON.
//! shortcut: lexical + brace/indent block extraction instead of C-linked tree-sitter grammars so builds
//! stay 100% pure Rust with < 1ms parse latency and zero cross-platform C compiler friction; upgrade to
//! tree-sitter if complex nested/macro syntax edge cases require full CST fidelity.

use crate::fnv1a_hex;
use crate::index::{WorkspaceIndexCache, read_safe_utf8, search_files};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolEntry {
    pub kind: String,
    pub name: String,
    pub signature: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOutline {
    pub path: String,
    pub language: String,
    pub line_count: usize,
    pub revision: String,
    pub imports: Vec<String>,
    pub symbols: Vec<SymbolEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolBody {
    pub name: String,
    pub kind: String,
    pub start_line: usize,
    pub end_line: usize,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolReadResult {
    pub path: String,
    pub revision: String,
    pub found: Vec<SymbolBody>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPackFile {
    pub path: String,
    pub revision: String,
    pub match_lines: Vec<usize>,
    pub outline: Vec<String>,
    pub snippets: Vec<SymbolBody>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPackResult {
    pub query: String,
    pub total_hits: usize,
    pub files: Vec<ContextPackFile>,
    pub estimated_tokens: usize,
    pub truncated: bool,
}

pub fn detect_language(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") {
        "typescript"
    } else if lower.ends_with(".js") || lower.ends_with(".jsx") || lower.ends_with(".mjs") {
        "javascript"
    } else if lower.ends_with(".rs") {
        "rust"
    } else if lower.ends_with(".py") {
        "python"
    } else if lower.ends_with(".go") {
        "go"
    } else if lower.ends_with(".json") {
        "json"
    } else {
        "text"
    }
}

pub fn extract_outline(path: &str, content: &str) -> FileOutline {
    let language = detect_language(path).to_owned();
    let lines: Vec<&str> = content.lines().collect();
    let revision = fnv1a_hex(content.as_bytes());
    let mut imports = Vec::new();
    let mut symbols = Vec::new();

    for (idx, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('#')
            || trimmed.starts_with('*')
        {
            continue;
        }
        if is_import_line(&language, trimmed) {
            if imports.len() < 20 {
                imports.push(trimmed.chars().take(120).collect());
            }
            continue;
        }
        if let Some((kind, name)) = parse_decl_header(&language, trimmed) {
            let end_line = if language == "python" {
                find_indent_block_end(&lines, idx)
            } else {
                find_brace_block_end(&lines, idx)
            };
            symbols.push(SymbolEntry {
                kind: kind.to_owned(),
                name,
                signature: trimmed.chars().take(140).collect(),
                start_line: idx + 1,
                end_line: end_line + 1,
            });
        }
    }

    FileOutline {
        path: path.to_owned(),
        language,
        line_count: lines.len(),
        revision,
        imports,
        symbols,
    }
}

pub fn read_symbols(path: &str, content: &str, requested: &[String]) -> SymbolReadResult {
    let outline = extract_outline(path, content);
    let lines: Vec<&str> = content.lines().collect();
    let mut found = Vec::new();
    let mut missing = Vec::new();

    for req in requested {
        let req_lower = req.to_ascii_lowercase();
        let matched = outline.symbols.iter().find(|s| {
            s.name.eq_ignore_ascii_case(&req_lower)
                || s.name
                    .to_ascii_lowercase()
                    .ends_with(&format!(".{req_lower}"))
        });
        if let Some(sym) = matched {
            // Include up to 3 lines of leading doc comments if present.
            let mut start_idx = sym.start_line.saturating_sub(1);
            let mut lookback = 0usize;
            while start_idx > 0 && lookback < 4 {
                let prev = lines[start_idx - 1].trim();
                if prev.starts_with("///")
                    || prev.starts_with("//")
                    || prev.starts_with("/**")
                    || prev.starts_with('*')
                    || prev.starts_with("*/")
                    || prev.starts_with('#')
                {
                    start_idx -= 1;
                    lookback += 1;
                } else {
                    break;
                }
            }
            let end_idx = sym.end_line.min(lines.len());
            let mut code = String::new();
            for (i, line) in lines[start_idx..end_idx].iter().enumerate() {
                code.push_str(&format!("{} | {line}\n", start_idx + i + 1));
            }
            found.push(SymbolBody {
                name: sym.name.clone(),
                kind: sym.kind.clone(),
                start_line: start_idx + 1,
                end_line: end_idx,
                code,
            });
        } else {
            missing.push(req.clone());
        }
    }

    SymbolReadResult {
        path: path.to_owned(),
        revision: outline.revision,
        found,
        missing,
    }
}

pub fn build_context_pack(
    cache: &mut WorkspaceIndexCache,
    workspace_root: &Path,
    query: &str,
    sub_path: Option<&str>,
    max_tokens: usize,
) -> Result<ContextPackResult, String> {
    let budget_bytes = max_tokens.clamp(256, 16_384) * 4;
    let hits = search_files(cache, workspace_root, query, sub_path, 80)?;
    let total_hits = hits.len();

    let mut by_file: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for hit in hits {
        by_file.entry(hit.path).or_default().push(hit.line);
    }

    let mut ranked: Vec<(String, Vec<usize>)> = by_file.into_iter().collect();
    ranked.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    let mut files = Vec::new();
    let mut used_bytes = 0usize;
    let mut truncated = false;

    for (rel_path, match_lines) in ranked.into_iter().take(6) {
        if used_bytes >= budget_bytes {
            truncated = true;
            break;
        }
        let Ok((_, content)) = read_safe_utf8(workspace_root, &rel_path) else {
            continue;
        };
        let outline = extract_outline(&rel_path, &content);
        let lines: Vec<&str> = content.lines().collect();

        let outline_lines: Vec<String> = outline
            .symbols
            .iter()
            .take(15)
            .map(|s| format!("L{}-{}: {} {}", s.start_line, s.end_line, s.kind, s.name))
            .collect();

        let mut snippets = Vec::new();
        for sym in &outline.symbols {
            let hit_inside = match_lines
                .iter()
                .any(|&ln| ln >= sym.start_line && ln <= sym.end_line);
            if !hit_inside {
                continue;
            }
            let start = sym.start_line.saturating_sub(1);
            let end = sym.end_line.min(lines.len()).min(start + 40);
            let mut code = String::new();
            for (i, line) in lines[start..end].iter().enumerate() {
                code.push_str(&format!("{} | {line}\n", start + i + 1));
            }
            if used_bytes + code.len() > budget_bytes {
                truncated = true;
                break;
            }
            used_bytes += code.len();
            snippets.push(SymbolBody {
                name: sym.name.clone(),
                kind: sym.kind.clone(),
                start_line: start + 1,
                end_line: end,
                code,
            });
            if snippets.len() >= 3 {
                break;
            }
        }

        used_bytes += outline_lines.iter().map(String::len).sum::<usize>();
        files.push(ContextPackFile {
            path: rel_path,
            revision: outline.revision,
            match_lines: match_lines.into_iter().take(10).collect(),
            outline: outline_lines,
            snippets,
        });
    }

    Ok(ContextPackResult {
        query: query.to_owned(),
        total_hits,
        files,
        estimated_tokens: used_bytes / 4,
        truncated,
    })
}

fn is_import_line(language: &str, trimmed: &str) -> bool {
    match language {
        "typescript" | "javascript" => {
            trimmed.starts_with("import ") || trimmed.starts_with("export * from")
        }
        "rust" => trimmed.starts_with("use ") || trimmed.starts_with("pub use "),
        "python" => trimmed.starts_with("import ") || trimmed.starts_with("from "),
        "go" => trimmed.starts_with("import "),
        _ => false,
    }
}

fn parse_decl_header(language: &str, trimmed: &str) -> Option<(&'static str, String)> {
    match language {
        "typescript" | "javascript" => {
            let rest = trimmed
                .strip_prefix("export default ")
                .or_else(|| trimmed.strip_prefix("export "))
                .unwrap_or(trimmed);
            let rest = rest.strip_prefix("async ").unwrap_or(rest);
            for (prefix, kind) in [
                ("function ", "function"),
                ("class ", "class"),
                ("interface ", "interface"),
                ("type ", "type"),
                ("enum ", "enum"),
            ] {
                if let Some(after) = rest.strip_prefix(prefix) {
                    let name = take_ident(after)?;
                    return Some((kind, name));
                }
            }
            if let Some(after) = rest.strip_prefix("const ")
                && (after.contains("=>") || after.contains("function("))
            {
                let name = take_ident(after)?;
                return Some(("const_fn", name));
            }
            None
        }
        "rust" => {
            let rest = trimmed
                .strip_prefix("pub(crate) ")
                .or_else(|| trimmed.strip_prefix("pub(super) "))
                .or_else(|| trimmed.strip_prefix("pub "))
                .unwrap_or(trimmed);
            let rest = rest.strip_prefix("async ").unwrap_or(rest);
            for (prefix, kind) in [
                ("fn ", "fn"),
                ("struct ", "struct"),
                ("enum ", "enum"),
                ("trait ", "trait"),
                ("mod ", "mod"),
                ("impl ", "impl"),
                ("impl<", "impl"),
            ] {
                if let Some(after) = rest.strip_prefix(prefix) {
                    let clean = if prefix == "impl<" {
                        skip_angle_generics(after)
                    } else {
                        after
                    };
                    let name = take_ident(clean)?;
                    return Some((kind, name));
                }
            }
            None
        }
        "python" => {
            let rest = trimmed.strip_prefix("async ").unwrap_or(trimmed);
            for (prefix, kind) in [("def ", "def"), ("class ", "class")] {
                if let Some(after) = rest.strip_prefix(prefix) {
                    let name = take_ident(after)?;
                    return Some((kind, name));
                }
            }
            None
        }
        "go" => {
            if let Some(after) = trimmed.strip_prefix("func ") {
                let after = if let Some(close) = after.find(')')
                    && after.starts_with('(')
                {
                    after[close + 1..].trim_start()
                } else {
                    after
                };
                let name = take_ident(after)?;
                return Some(("func", name));
            }
            if let Some(after) = trimmed.strip_prefix("type ") {
                let name = take_ident(after)?;
                return Some(("type", name));
            }
            None
        }
        _ => None,
    }
}

fn skip_angle_generics(after_open: &str) -> &str {
    let mut depth = 1usize;
    for (idx, ch) in after_open.char_indices() {
        if ch == '<' {
            depth += 1;
        } else if ch == '>' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return after_open[idx + 1..].trim_start();
            }
        }
    }
    after_open.trim_start()
}

fn take_ident(s: &str) -> Option<String> {
    let ident: String = s
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
        .collect();
    if ident.is_empty() { None } else { Some(ident) }
}

fn find_brace_block_end(lines: &[&str], start_idx: usize) -> usize {
    let mut depth: i32 = 0;
    let mut seen_open = false;
    let mut in_block_comment = false;

    for (offset, line) in lines[start_idx..].iter().enumerate() {
        let bytes = line.as_bytes();
        let mut i = 0usize;
        let mut quote: u8 = 0;
        let mut escaped = false;

        while i < bytes.len() {
            let b = bytes[i];
            if in_block_comment {
                if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    in_block_comment = false;
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }
            if quote != 0 {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == quote {
                    quote = 0;
                }
                i += 1;
                continue;
            }
            if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                break;
            }
            if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                in_block_comment = true;
                i += 2;
                continue;
            }
            if b == b'"' || b == b'\'' || b == b'`' {
                quote = b;
                i += 1;
                continue;
            }
            if b == b'{' {
                depth += 1;
                seen_open = true;
            } else if b == b'}' {
                depth -= 1;
                if seen_open && depth <= 0 {
                    return start_idx + offset;
                }
            }
            i += 1;
        }
        if !seen_open && !in_block_comment && line.trim_end().ends_with(';') {
            return start_idx + offset;
        }
    }
    (start_idx + 1).min(lines.len().saturating_sub(1))
}

fn find_indent_block_end(lines: &[&str], start_idx: usize) -> usize {
    let base_indent = lines[start_idx]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .count();
    let mut last = start_idx;
    for (offset, line) in lines[start_idx + 1..].iter().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
        if indent <= base_indent {
            break;
        }
        last = start_idx + 1 + offset;
    }
    last
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_outline_and_reads_exact_symbol_body() {
        let src = r#"import { foo } from './foo.js'

/// Computes the answer.
export function computeAnswer(x: number): number {
  const y = x * 2
  return y + 1
}

export class Worker {
  run() {
    return computeAnswer(20)
  }
}
"#;
        let outline = extract_outline("src/demo.ts", src);
        assert_eq!(outline.language, "typescript");
        assert_eq!(outline.imports.len(), 1);
        assert_eq!(outline.symbols.len(), 2);
        assert_eq!(outline.symbols[0].name, "computeAnswer");

        let read = read_symbols(
            "src/demo.ts",
            src,
            &["computeAnswer".into(), "missingFn".into()],
        );
        assert_eq!(read.found.len(), 1);
        assert!(read.found[0].code.contains("Computes the answer"));
        assert!(read.found[0].code.contains("return y + 1"));
        assert_eq!(read.missing, vec!["missingFn"]);
    }
}
