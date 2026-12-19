use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::{Arc, Mutex};
use stride_core::ast::{build_context_pack, extract_outline, read_symbols};
use stride_core::batch::{BatchEditOp, BatchReadRequest, execute_batch_edit, execute_batch_read};
use stride_core::compact::{RefStore, compact_json_output, compact_shell_output};
use stride_core::dedup::ReadDedupStore;
use stride_core::index::{WorkspaceIndexCache, read_safe_utf8};
use stride_core::router::{ToolDescriptor, route_tools};
use stride_core::telemetry::TelemetryStore;

/// Hot-path in-memory state (never blocked by disk I/O).
struct HotState {
    telemetry: TelemetryStore,
    refs: RefStore,
    dedup: ReadDedupStore,
    disposed: bool,
}

impl HotState {
    fn new() -> Self {
        Self {
            telemetry: TelemetryStore::new(),
            refs: RefStore::new(),
            dedup: ReadDedupStore::new(),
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

pub struct ScanWorkspaceTask {
    disk: Arc<Mutex<WorkspaceIndexCache>>,
    workspace_root: String,
    force_refresh: bool,
}

#[napi]
impl Task for ScanWorkspaceTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let mut disk = self
                .disk
                .lock()
                .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
            let files = disk
                .scan(Path::new(&self.workspace_root), self.force_refresh)
                .map_err(Error::from_reason)?;
            to_json(&files)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct OutlineFilesTask {
    workspace_root: String,
    paths: Vec<String>,
}

#[napi]
impl Task for OutlineFilesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let root = Path::new(&self.workspace_root);
            let mut results = Vec::with_capacity(self.paths.len().min(20));
            for p in self.paths.iter().take(20) {
                match read_safe_utf8(root, p) {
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

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ReadSymbolsTask {
    workspace_root: String,
    path: String,
    symbols: Vec<String>,
}

#[napi]
impl Task for ReadSymbolsTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let (rel, content) = read_safe_utf8(Path::new(&self.workspace_root), &self.path)
                .map_err(Error::from_reason)?;
            let res = read_symbols(&rel, &content, &self.symbols);
            to_json(&res)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct ContextPackTask {
    disk: Arc<Mutex<WorkspaceIndexCache>>,
    workspace_root: String,
    query: String,
    sub_path: Option<String>,
    max_tokens: u32,
}

#[napi]
impl Task for ContextPackTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let mut disk = self
                .disk
                .lock()
                .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
            let res = build_context_pack(
                &mut disk,
                Path::new(&self.workspace_root),
                &self.query,
                self.sub_path.as_deref(),
                self.max_tokens as usize,
            )
            .map_err(Error::from_reason)?;
            to_json(&res)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct BatchReadTask {
    disk: Arc<Mutex<WorkspaceIndexCache>>,
    workspace_root: String,
    requests_json: String,
    max_total_bytes: u32,
}

#[napi]
impl Task for BatchReadTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let requests: Vec<BatchReadRequest> = serde_json::from_str(&self.requests_json)
                .map_err(|e| Error::from_reason(format!("invalid requests_json: {e}")))?;
            let mut disk = self
                .disk
                .lock()
                .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
            let res = execute_batch_read(
                &mut disk,
                Path::new(&self.workspace_root),
                &requests,
                self.max_total_bytes as usize,
            );
            to_json(&res)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct BatchEditTask {
    disk: Arc<Mutex<WorkspaceIndexCache>>,
    workspace_root: String,
    read_only: bool,
    edits_json: String,
}

#[napi]
impl Task for BatchEditTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        guard_ffi(|| {
            let edits: Vec<BatchEditOp> = serde_json::from_str(&self.edits_json)
                .map_err(|e| Error::from_reason(format!("invalid edits_json: {e}")))?;
            let mut disk = self
                .disk
                .lock()
                .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
            let res = execute_batch_edit(
                &mut disk,
                Path::new(&self.workspace_root),
                self.read_only,
                &edits,
            );
            to_json(&res)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub struct StrideRuntime {
    hot: Mutex<HotState>,
    disk: Arc<Mutex<WorkspaceIndexCache>>,
}

#[napi]
impl StrideRuntime {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        guard_ffi(|| {
            Ok(Self {
                hot: Mutex::new(HotState::new()),
                disk: Arc::new(Mutex::new(WorkspaceIndexCache::new())),
            })
        })
    }

    #[napi]
    pub fn abi_version(&self) -> u32 {
        5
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
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            if hot.disposed {
                return Ok(());
            }
            hot.telemetry.record_llm_step(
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
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            if hot.disposed {
                return Ok(());
            }
            hot.telemetry.record_tool_call(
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
            let hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            if hot.disposed {
                return Ok(None);
            }
            match hot.telemetry.snapshot(&session_id) {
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
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            let res = compact_shell_output(&mut hot.refs, &session_id, &raw, max_bytes as usize);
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
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            let res = compact_json_output(&mut hot.refs, &session_id, &raw, max_bytes as usize);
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
            let hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            let res = hot.refs.read(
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
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            let res =
                hot.dedup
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
    ) -> AsyncTask<ScanWorkspaceTask> {
        AsyncTask::new(ScanWorkspaceTask {
            disk: Arc::clone(&self.disk),
            workspace_root,
            force_refresh,
        })
    }

    #[napi]
    pub fn invalidate_workspace_cache(&self, workspace_root: String) -> Result<()> {
        guard_ffi(|| {
            let mut disk = self
                .disk
                .lock()
                .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
            disk.invalidate(Path::new(&workspace_root));
            Ok(())
        })
    }

    #[napi]
    pub fn outline_files_json(
        &self,
        workspace_root: String,
        paths: Vec<String>,
    ) -> AsyncTask<OutlineFilesTask> {
        AsyncTask::new(OutlineFilesTask {
            workspace_root,
            paths,
        })
    }

    #[napi]
    pub fn read_symbols_json(
        &self,
        workspace_root: String,
        path: String,
        symbols: Vec<String>,
    ) -> AsyncTask<ReadSymbolsTask> {
        AsyncTask::new(ReadSymbolsTask {
            workspace_root,
            path,
            symbols,
        })
    }

    #[napi]
    pub fn context_pack_json(
        &self,
        workspace_root: String,
        query: String,
        sub_path: Option<String>,
        max_tokens: u32,
    ) -> AsyncTask<ContextPackTask> {
        AsyncTask::new(ContextPackTask {
            disk: Arc::clone(&self.disk),
            workspace_root,
            query,
            sub_path,
            max_tokens,
        })
    }

    #[napi]
    pub fn batch_read_json(
        &self,
        workspace_root: String,
        requests_json: String,
        max_total_bytes: u32,
    ) -> AsyncTask<BatchReadTask> {
        AsyncTask::new(BatchReadTask {
            disk: Arc::clone(&self.disk),
            workspace_root,
            requests_json,
            max_total_bytes,
        })
    }

    #[napi]
    pub fn batch_edit_json(
        &self,
        workspace_root: String,
        read_only: bool,
        edits_json: String,
    ) -> AsyncTask<BatchEditTask> {
        AsyncTask::new(BatchEditTask {
            disk: Arc::clone(&self.disk),
            workspace_root,
            read_only,
            edits_json,
        })
    }

    #[napi]
    pub fn dispose_session(&self, session_id: String) -> Result<()> {
        guard_ffi(|| {
            let mut hot = self
                .hot
                .lock()
                .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
            hot.telemetry.dispose_session(&session_id);
            hot.refs.dispose_session(&session_id);
            hot.dedup.dispose_session(&session_id);
            Ok(())
        })
    }

    #[napi]
    pub fn dispose(&self) -> Result<()> {
        guard_ffi(|| {
            {
                let mut hot = self
                    .hot
                    .lock()
                    .map_err(|_| Error::from_reason("stride hot state mutex poisoned"))?;
                hot.disposed = true;
                hot.telemetry = TelemetryStore::new();
                hot.refs = RefStore::new();
                hot.dedup = ReadDedupStore::new();
            }
            {
                let mut disk = self
                    .disk
                    .lock()
                    .map_err(|_| Error::from_reason("stride disk cache mutex poisoned"))?;
                disk.clear();
            }
            Ok(())
        })
    }
}
