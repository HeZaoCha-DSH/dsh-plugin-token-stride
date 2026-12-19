use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::Mutex;
use stride_core::ast::{build_context_pack, extract_outline, read_symbols};
use stride_core::batch::{BatchEditOp, BatchReadRequest, execute_batch_edit, execute_batch_read};
use stride_core::compact::{RefStore, compact_json_output, compact_shell_output};
use stride_core::dedup::ReadDedupStore;
use stride_core::index::{WorkspaceIndexCache, read_safe_utf8, search_files};
use stride_core::router::{ToolDescriptor, route_tools};
use stride_core::telemetry::TelemetryStore;

struct InnerState {
    telemetry: TelemetryStore,
    refs: RefStore,
    dedup: ReadDedupStore,
    index_cache: WorkspaceIndexCache,
    disposed: bool,
}

impl InnerState {
    fn new() -> Self {
        Self {
            telemetry: TelemetryStore::new(),
            refs: RefStore::new(),
            dedup: ReadDedupStore::new(),
            index_cache: WorkspaceIndexCache::new(),
            disposed: false,
        }
    }
}

fn guard_ffi<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(res) => res,
        Err(_) => Err(Error::from_reason(
            "stride-napi internal panic caught at FFI boundary",
        )),
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value)
        .map_err(|e| Error::from_reason(format!("json serialize failed: {e}")))
}

#[napi]
pub struct StrideRuntime {
    state: Mutex<InnerState>,
}

#[napi]
impl StrideRuntime {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        guard_ffi(|| {
            Ok(Self {
                state: Mutex::new(InnerState::new()),
            })
        })
    }

    #[napi]
    pub fn abi_version(&self) -> u32 {
        3
    }

    #[napi]
    pub fn record_llm_step(
        &self,
        session_id: String,
        input_tokens: u32,
        cached_tokens: u32,
        output_tokens: u32,
        duration_ms: u32,
    ) -> Result<()> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            if inner.disposed {
                return Ok(());
            }
            inner.telemetry.record_llm_step(
                &session_id,
                u64::from(input_tokens),
                u64::from(cached_tokens),
                u64::from(output_tokens),
                u64::from(duration_ms),
            );
            Ok(())
        })
    }

    #[napi]
    pub fn record_tool_call(
        &self,
        session_id: String,
        tool_name: String,
        duration_ms: u32,
        raw_bytes: u32,
        compacted_bytes: u32,
        is_error: bool,
    ) -> Result<()> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            if inner.disposed {
                return Ok(());
            }
            inner.telemetry.record_tool_call(
                &session_id,
                &tool_name,
                u64::from(duration_ms),
                u64::from(raw_bytes),
                u64::from(compacted_bytes),
                is_error,
            );
            Ok(())
        })
    }

    #[napi]
    pub fn telemetry_snapshot_json(&self, session_id: String) -> Result<Option<String>> {
        guard_ffi(|| {
            let inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            if inner.disposed {
                return Ok(None);
            }
            match inner.telemetry.snapshot(&session_id) {
                Some(snap) => Ok(Some(to_json(&snap)?)),
                None => Ok(None),
            }
        })
    }

    #[napi]
    pub fn compact_shell_json(
        &self,
        session_id: String,
        raw: String,
        max_bytes: u32,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = compact_shell_output(&mut inner.refs, &session_id, &raw, max_bytes as usize);
            to_json(&res)
        })
    }

    #[napi]
    pub fn compact_json_payload(
        &self,
        session_id: String,
        raw: String,
        max_bytes: u32,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = compact_json_output(&mut inner.refs, &session_id, &raw, max_bytes as usize);
            to_json(&res)
        })
    }

    #[napi]
    pub fn read_ref_json(
        &self,
        session_id: String,
        ref_id: String,
        offset_line: u32,
        limit_lines: u32,
        keyword: Option<String>,
    ) -> Result<String> {
        guard_ffi(|| {
            let inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = inner.refs.read(
                &session_id,
                &ref_id,
                offset_line as usize,
                limit_lines as usize,
                keyword.as_deref(),
            );
            to_json(&res)
        })
    }

    #[napi]
    pub fn dedup_read_json(
        &self,
        session_id: String,
        key: String,
        call_id: String,
        content: String,
        live_call_ids: Vec<String>,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res =
                inner
                    .dedup
                    .check_or_record(&session_id, &key, &call_id, &content, &live_call_ids);
            to_json(&res)
        })
    }

    #[napi]
    pub fn route_tools_json(
        &self,
        user_message: String,
        available_tools_json: String,
        already_unlocked: Vec<String>,
    ) -> Result<String> {
        guard_ffi(|| {
            let available: Vec<ToolDescriptor> = serde_json::from_str(&available_tools_json)
                .map_err(|e| Error::from_reason(format!("invalid available_tools_json: {e}")))?;
            let plan = route_tools(&user_message, &available, &already_unlocked);
            to_json(&plan)
        })
    }

    #[napi]
    pub fn scan_workspace_json(
        &self,
        workspace_root: String,
        force_refresh: bool,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let files = inner
                .index_cache
                .scan(Path::new(&workspace_root), force_refresh)
                .map_err(Error::from_reason)?;
            to_json(&files)
        })
    }

    #[napi]
    pub fn search_workspace_json(
        &self,
        workspace_root: String,
        query: String,
        sub_path: Option<String>,
        max_hits: u32,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let hits = search_files(
                &mut inner.index_cache,
                Path::new(&workspace_root),
                &query,
                sub_path.as_deref(),
                max_hits as usize,
            )
            .map_err(Error::from_reason)?;
            to_json(&hits)
        })
    }

    #[napi]
    pub fn outline_files_json(&self, workspace_root: String, paths: Vec<String>) -> Result<String> {
        guard_ffi(|| {
            let root = Path::new(&workspace_root);
            let mut results = Vec::with_capacity(paths.len().min(20));
            for p in paths.into_iter().take(20) {
                match read_safe_utf8(root, &p) {
                    Ok((rel, content)) => results.push(serde_json::json!({
                        "ok": true,
                        "outline": extract_outline(&rel, &content),
                    })),
                    Err(err) => results.push(serde_json::json!({
                        "ok": false,
                        "path": p,
                        "error": err,
                    })),
                }
            }
            to_json(&results)
        })
    }

    #[napi]
    pub fn read_symbols_json(
        &self,
        workspace_root: String,
        path: String,
        symbols: Vec<String>,
    ) -> Result<String> {
        guard_ffi(|| {
            let (rel, content) =
                read_safe_utf8(Path::new(&workspace_root), &path).map_err(Error::from_reason)?;
            let res = read_symbols(&rel, &content, &symbols);
            to_json(&res)
        })
    }

    #[napi]
    pub fn context_pack_json(
        &self,
        workspace_root: String,
        query: String,
        sub_path: Option<String>,
        max_tokens: u32,
    ) -> Result<String> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = build_context_pack(
                &mut inner.index_cache,
                Path::new(&workspace_root),
                &query,
                sub_path.as_deref(),
                max_tokens as usize,
            )
            .map_err(Error::from_reason)?;
            to_json(&res)
        })
    }

    #[napi]
    pub fn batch_read_json(
        &self,
        workspace_root: String,
        requests_json: String,
        max_total_bytes: u32,
    ) -> Result<String> {
        guard_ffi(|| {
            let requests: Vec<BatchReadRequest> = serde_json::from_str(&requests_json)
                .map_err(|e| Error::from_reason(format!("invalid requests_json: {e}")))?;
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = execute_batch_read(
                &mut inner.index_cache,
                Path::new(&workspace_root),
                &requests,
                max_total_bytes as usize,
            );
            to_json(&res)
        })
    }

    #[napi]
    pub fn batch_edit_json(
        &self,
        workspace_root: String,
        read_only: bool,
        edits_json: String,
    ) -> Result<String> {
        guard_ffi(|| {
            let edits: Vec<BatchEditOp> = serde_json::from_str(&edits_json)
                .map_err(|e| Error::from_reason(format!("invalid edits_json: {e}")))?;
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            let res = execute_batch_edit(
                &mut inner.index_cache,
                Path::new(&workspace_root),
                read_only,
                &edits,
            );
            to_json(&res)
        })
    }

    #[napi]
    pub fn dispose_session(&self, session_id: String) -> Result<()> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            inner.telemetry.dispose_session(&session_id);
            inner.refs.dispose_session(&session_id);
            inner.dedup.dispose_session(&session_id);
            Ok(())
        })
    }

    #[napi]
    pub fn dispose(&self) -> Result<()> {
        guard_ffi(|| {
            let mut inner = self
                .state
                .lock()
                .map_err(|_| Error::from_reason("stride state mutex poisoned"))?;
            inner.disposed = true;
            inner.telemetry = TelemetryStore::new();
            inner.refs = RefStore::new();
            inner.dedup = ReadDedupStore::new();
            inner.index_cache.clear();
            Ok(())
        })
    }
}
