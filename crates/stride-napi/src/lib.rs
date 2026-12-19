use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;
use stride_core::compact::{RefStore, compact_json_output, compact_shell_output};
use stride_core::dedup::ReadDedupStore;
use stride_core::telemetry::TelemetryStore;

struct InnerState {
    telemetry: TelemetryStore,
    refs: RefStore,
    dedup: ReadDedupStore,
    disposed: bool,
}

impl InnerState {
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
        1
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
            Ok(())
        })
    }
}
