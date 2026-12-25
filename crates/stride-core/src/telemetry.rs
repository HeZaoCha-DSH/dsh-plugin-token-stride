use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

const MAX_SESSIONS: usize = 256;
const MAX_TOOLS_PER_SESSION: usize = 128;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStats {
    pub calls: u64,
    pub errors: u64,
    pub total_ms: u64,
    pub raw_bytes: u64,
    pub compacted_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRankEntry {
    pub tool: String,
    pub calls: u64,
    pub errors: u64,
    pub total_ms: u64,
    pub raw_bytes: u64,
    pub compacted_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub llm_steps: u64,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub cache_hit_ratio: f64,
    pub total_llm_ms: u64,
    pub total_tool_calls: u64,
    pub total_tool_errors: u64,
    pub total_tool_ms: u64,
    pub raw_output_bytes: u64,
    pub compacted_output_bytes: u64,
    pub bytes_saved: u64,
    pub top_tools_by_bytes: Vec<ToolRankEntry>,
    pub top_tools_by_ms: Vec<ToolRankEntry>,
}

#[derive(Debug, Default)]
struct SessionRecord {
    llm_steps: u64,
    input_tokens: u64,
    cached_tokens: u64,
    output_tokens: u64,
    total_llm_ms: u64,
    tools: HashMap<String, ToolStats>,
}

#[derive(Debug, Default)]
pub struct TelemetryStore {
    order: VecDeque<String>,
    sessions: HashMap<String, SessionRecord>,
}

impl TelemetryStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn ensure_session(&mut self, session_id: &str) -> &mut SessionRecord {
        if !self.sessions.contains_key(session_id) {
            while self.sessions.len() >= MAX_SESSIONS {
                if let Some(oldest) = self.order.pop_front() {
                    self.sessions.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(session_id.to_owned());
            self.sessions
                .insert(session_id.to_owned(), SessionRecord::default());
        }
        self.sessions.entry(session_id.to_owned()).or_default()
    }

    pub fn record_llm_step(
        &mut self,
        session_id: &str,
        input_tokens: u64,
        cached_tokens: u64,
        output_tokens: u64,
        duration_ms: u64,
    ) {
        let rec = self.ensure_session(session_id);
        rec.llm_steps = rec.llm_steps.saturating_add(1);
        rec.input_tokens = rec.input_tokens.saturating_add(input_tokens);
        rec.cached_tokens = rec
            .cached_tokens
            .saturating_add(cached_tokens.min(input_tokens));
        rec.output_tokens = rec.output_tokens.saturating_add(output_tokens);
        rec.total_llm_ms = rec.total_llm_ms.saturating_add(duration_ms);
    }

    pub fn record_tool_call(
        &mut self,
        session_id: &str,
        tool_name: &str,
        duration_ms: u64,
        raw_bytes: u64,
        compacted_bytes: u64,
        is_error: bool,
    ) {
        let rec = self.ensure_session(session_id);
        let key = if rec.tools.contains_key(tool_name) || rec.tools.len() < MAX_TOOLS_PER_SESSION {
            tool_name
        } else {
            "_other"
        };
        let stat = rec.tools.entry(key.to_owned()).or_default();
        stat.calls = stat.calls.saturating_add(1);
        if is_error {
            stat.errors = stat.errors.saturating_add(1);
        }
        stat.total_ms = stat.total_ms.saturating_add(duration_ms);
        stat.raw_bytes = stat.raw_bytes.saturating_add(raw_bytes);
        stat.compacted_bytes = stat.compacted_bytes.saturating_add(compacted_bytes);
    }

    pub fn snapshot(&self, session_id: &str) -> Option<SessionSummary> {
        let rec = self.sessions.get(session_id)?;
        let mut total_tool_calls = 0u64;
        let mut total_tool_errors = 0u64;
        let mut total_tool_ms = 0u64;
        let mut raw_output_bytes = 0u64;
        let mut compacted_output_bytes = 0u64;

        let mut entries: Vec<ToolRankEntry> = rec
            .tools
            .iter()
            .map(|(tool, st)| {
                total_tool_calls = total_tool_calls.saturating_add(st.calls);
                total_tool_errors = total_tool_errors.saturating_add(st.errors);
                total_tool_ms = total_tool_ms.saturating_add(st.total_ms);
                raw_output_bytes = raw_output_bytes.saturating_add(st.raw_bytes);
                compacted_output_bytes = compacted_output_bytes.saturating_add(st.compacted_bytes);
                ToolRankEntry {
                    tool: tool.clone(),
                    calls: st.calls,
                    errors: st.errors,
                    total_ms: st.total_ms,
                    raw_bytes: st.raw_bytes,
                    compacted_bytes: st.compacted_bytes,
                }
            })
            .collect();

        entries.sort_by(|a, b| {
            b.raw_bytes
                .cmp(&a.raw_bytes)
                .then_with(|| a.tool.cmp(&b.tool))
        });
        let top_tools_by_bytes = entries.iter().take(5).cloned().collect();

        entries.sort_by(|a, b| {
            b.total_ms
                .cmp(&a.total_ms)
                .then_with(|| a.tool.cmp(&b.tool))
        });
        let top_tools_by_ms = entries.into_iter().take(5).collect();

        let cache_hit_ratio = if rec.input_tokens > 0 {
            rec.cached_tokens as f64 / rec.input_tokens as f64
        } else {
            0.0
        };

        Some(SessionSummary {
            session_id: session_id.to_owned(),
            llm_steps: rec.llm_steps,
            input_tokens: rec.input_tokens,
            cached_tokens: rec.cached_tokens,
            output_tokens: rec.output_tokens,
            cache_hit_ratio,
            total_llm_ms: rec.total_llm_ms,
            total_tool_calls,
            total_tool_errors,
            total_tool_ms,
            raw_output_bytes,
            compacted_output_bytes,
            bytes_saved: raw_output_bytes.saturating_sub(compacted_output_bytes),
            top_tools_by_bytes,
            top_tools_by_ms,
        })
    }

    pub fn dispose_session(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.order.retain(|id| id != session_id);
    }

    pub fn session_count(&self) -> usize {
        self.sessions.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_and_summarizes_session_metrics() {
        let mut store = TelemetryStore::new();
        store.record_llm_step("s1", 10_000, 8_000, 500, 1_200);
        store.record_tool_call("s1", "ops_bash", 350, 20_000, 2_000, false);
        store.record_tool_call("s1", "mcp_search", 120, 12_000, 1_500, true);

        let snap = store.snapshot("s1").expect("summary exists");
        assert_eq!(snap.llm_steps, 1);
        assert!((snap.cache_hit_ratio - 0.8).abs() < 1e-6);
        assert_eq!(snap.bytes_saved, 28_500);
        assert_eq!(snap.total_tool_errors, 1);
        assert_eq!(snap.top_tools_by_bytes[0].tool, "ops_bash");
    }

    #[test]
    fn evicts_oldest_session_when_over_capacity() {
        let mut store = TelemetryStore::new();
        for idx in 0..(MAX_SESSIONS + 5) {
            store.record_llm_step(&format!("s{idx}"), 100, 50, 10, 10);
        }
        assert_eq!(store.session_count(), MAX_SESSIONS);
        assert!(store.snapshot("s0").is_none());
        assert!(store.snapshot(&format!("s{}", MAX_SESSIONS + 4)).is_some());
    }
}
