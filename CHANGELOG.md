# Changelog

All notable changes to `dsh-token-stride` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.3] - 2026-12-29

### Fixed
- **Agent-Scoped Dynamic Tool Isolation in Zero-Turn Routing**: Excluded non-inherited agent-scoped tools (such as `cua_run_code` and `skill("office")`-activated `document_render` / `document_convert` / `document_recalculate`) from `routeTools` and `scopedTools.restrict({ allow })`, eliminating duplicate entries in `token-stride:long-tail-index` and preventing `tools.restrict()` exceptions when agent-scoped tools are present or dispatched.
- **Generic Verb Stopword Filtering (`router.rs` & `fallback-runtime.ts`)**: Filtered generic action tokens (`open`, `close`, `edit`, `view`, `create`, `update`, `delete`, `remove`, `enter`, `exit`, `send`, `status`, `tree`, `pull`, `reply`, `tasks`, `event`, `code`) during token-based zero-turn matching so ordinary prompts containing `"edit"` or `"opened in ..."` no longer prematurely unlock `schedule_edit` or `terminal_open`.
- **`sandboxPolicy` Multi-Root & `danger-full-access` Alignment + Full-Path Credential Firewall**: `stride_outline`, `stride_read_symbol`, `stride_context_pack`, `stride_batch_read`, and `stride_batch_edit` now honor `sandboxPolicy` `additionalWritableRoots` (e.g. linked git worktrees) and explicit `danger-full-access` absolute paths (refusing filesystem root `/` or drive roots), while enforcing `is_credential_path` on both relative and canonical full paths across Rust (`index.rs`) and JS fallback (`fallback-runtime.ts`).
- **Exact npm SemVer Prerelease Range**: Updated `engines.dsh` to `>=0.3.0-rc.2 <0.4 || >=0.4.0-rc.1 <0.5` and normalized `repository.url` to `git+https://...`.

## [1.4.2] - 2026-12-28

### Changed
- **DSH `0.4.x` Compatibility**: Widened `engines.dsh` from `^0.3.0-rc.2` to `>=0.3.0-rc.2 <0.5` and updated `scripts/package-check.mjs` to accept `0.3.x`/`0.4.x` ranges after verifying `@deepseek-ai/dsh-*@0.4.0-rc.1` compatibility across all used hooks (`system-prompt/assemble`, `agent/pre-step`, `llm/stream`, `tools/pre-execute`, `tools/post-execute`).

## [1.4.1] - 2026-12-25

### Fixed
- **Crash-Safe Atomic `batchEdit` Writes**: Replaced predictable temp filenames in `crates/stride-core/src/batch.rs` (`write_atomic_bytes`) with unique `OpenOptions::create_new` handles, explicit `sync_all()`, handle drop before `rename()`, and automatic temp-file cleanup on failure/partial errors (verified with 4-thread concurrency and simulated rename-failure regression tests).
- **Windows Cross-Slash `dedupRead` Key Normalization**: Normalized `\` and `/` separators identically in exported `buildReadKey()` (`src/plugin.ts`) so repeated reads across mixed Windows path styles fold consistently without stale cache leaks.
- **Exception-Safe `inflightStart` Cleanup**: Wrapped `tools/pre-execute` dispatch bookkeeping in `try / catch` so `deny`, `block`, and thrown errors never leak in-flight latency entries.

## [1.4.0] - 2026-12-25

### Fixed
- **Idempotent & Parallel-Safe `stride_dispatch` (Zero `DISPATCH_DENIED` Deadlocks)**: Allowed `stride_dispatch` to invoke tools already promoted into `state.unlocked` alongside `state.hiddenTools`, eliminating failures when the model sends parallel batches or repeat `stride_dispatch` calls in the same session. Missing tools in the current agent scope now return a clear non-retryable `TOOL_UNAVAILABLE_IN_SCOPE` hint.
- **Built-in Execution & Editing Tools Always Visible**: Pinned `bash`, `pwsh`, `shell`, `run_command`, `write`, `edit`, and `apply_patch` into `CORE_TOOLS` across both Rust (`crates/stride-core/src/router.rs`) and JS fallback (`src/fallback-runtime.ts`) so non-code prompts (e.g. report writing) and resumed subagents never lose core host tools.
- **Multi-Subagent Root Session Protection**: Raised `MAX_SESSIONS` from `32` to `256` across Rust stores, JS fallback, and `routesBySession`, with subagent-first LRU eviction preserving root sessions when spawning >32 concurrent/sequential subagents.

### Added
- **Full-Power ("满血模式") Coordination**: Reads shared session state via `Symbol.for('dsh.harness.fullPowerSessions')`; when active, lifts long-tail tool restrictions, skips read deduplication, and raises compaction thresholds to `32 KiB`.
- **Rust `1.100.1` Toolchain & CI Mirror Sync**: Added `rust-toolchain.toml` (`1.100.1`), updated CI pipelines to Rust `1.100.1`, and added leak-proof `GIT_CONFIG_GLOBAL` GitHub mirror push on `tag_push`.

## [1.3.6] - 2026-12-24

### Fixed
- **Team & Workflow Tools Always Visible**: Added `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`, `send_message`, and `workflow` to `CORE_TOOLS` across both Rust (`crates/stride-core/src/router.rs`) and JS fallback (`src/fallback-runtime.ts`), ensuring Agent Team task boards remain visible when Team Mode is enabled and allowing `dsh-anchored-preset` to detect `inferred_team` accurately on Turn 1.
- **`/goal` & Unclaimed Pre-Step Auto-Clamp**: Initialized session route state on `agent/pre-step` when an unrouted 39+ tool catalog is detected without a prior `agent/inbox/claimed` user message (e.g. `/goal` rounds), preventing 75-tool schema leaks.

## [1.3.5] - 2026-12-22

### Fixed
- **Anchored Mode Post-Promotion Re-Clamp**: Added an `O(1)` `agent/pre-step` guard in `src/plugin.ts` that detects when a companion preset (e.g. `dsh-anchored-preset`) lifts its Turn-1 restriction and exposes the full 70+ host tool catalog mid-session, immediately re-clamping back to the lean `allowTools` catalog (~30–34 tools) instead of leaking 75 tool schemas on every subsequent step.

## [1.3.4] - 2026-12-22

### Fixed
- **Critical (`stride_dispatch`)**: Released active `scopedTools.restrict` allowlist before resolving hidden long-tail tools in `stride_dispatch`, fixing `TOOL_NOT_FOUND` failures for every hidden tool under real DSH scoped tool registries while re-applying restrictions for remaining hidden tools.
- **Control-Plane Always-Visible Allowlist**: Pinned `skill`, `read_image`, `wait_agent`, `list_agents`, `list_subagent_models`, `job_list`, `job_output`, and `job_kill` into `CORE_TOOLS` across both Rust (`crates/stride-core/src/router.rs`) and JS fallback (`src/fallback-runtime.ts`), and expanded workflow shell trigger keywords (`loop`, `cnb`, `deploy`, `复测`, `验收`, `脚本`, `命令`, `部署`).

## [1.3.2] - 2026-12-21

### Fixed
- **Critical**: Fixed `clean_terminal_text` in `crates/stride-core/src/compact.rs` stripping every Windows `\r\n` shell line to empty text (trailing `\r` is now removed before checking mid-line `\r` progress overwrites), and ensured short outputs normalized only for `\r\n` -> `\n` are not reported as `compacted: true`.
- Aligned `head_tail_slice` (Rust) and `compactShellJson` head truncation (JS fallback) to newline boundaries so multi-byte CJK logs break cleanly on full lines.
- Hardened `src/fallback-runtime.ts` to strip OSC escape sequences (`\x1b]...\x07` / `\x1b\\`), slice strings by Unicode code points (preventing split Emoji surrogate pairs), and decode files with strict `TextDecoder('utf-8', { fatal: true })` (returning `ERR_INVALID_ENCODING` instead of silent `U+FFFD` mojibake).

### Changed
- Upgraded `stride_telemetry`, `stride_read_ref`, `stride_read_symbol`, `stride_context_pack`, `stride_batch_read`, `stride_batch_edit`, and `stride_dispatch` `output.render()` formatting to clean multi-line UTF-8 output instead of single-line escaped JSON.

## [1.3.1] - 2026-12-21

### Security
- Pinned official SHA-256 digests (`sha256sum -c -`) for external CI binaries (`cargo-xwin v0.25.0` and `cargo-audit v0.23.0`) across `push`, `pull_request`, and `tag_push` pipelines in `.cnb.yml`.
- Added unified supply-chain gate `scripts/security-check.mjs` (`pnpm audit:security`) enforcing `pnpm audit --prod --audit-level=high`, RustSec `cargo audit`, CI SHA-256 pinning verification, and zero lifecycle install scripts across production npm dependencies.

## [1.3.0] - 2026-12-21

### Fixed
- Resolved the missing `native/win32-x64/stride_core.node` startup failure on Windows DSH Desktop by cross-compiling and shipping prebuilt **`win32-x64`**, **`linux-x64`**, and **`linux-arm64`** native addons directly in the npm package.

### Added
- Zero-dependency pure-TS fallback runtime (`src/fallback-runtime.ts`) automatically engaged when no native addon exists for the current platform (e.g. macOS `darwin-arm64`/`darwin-x64`), preserving identical security boundaries (symlink checks, credential firewall, fail-closed `batchEdit`, DSH control-plane protection).
- `runtimeInfo()` on `StrideRuntimeClient`, `requireNative` strict option in `loadStrideRuntime`, and `runtime` backend diagnostics (`"native" | "js-fallback"`) in `stride_telemetry`.
- `--target` / `--xwin` cross-compilation support in `scripts/build-native.mjs` and `--require-multi-native` gate in `scripts/package-check.mjs`.
- Live registry & native-execution E2E support (`--from-registry` / `--registry`) in `scripts/test-dsh-e2e.mjs` and unit suite `test/fallback.test.ts`.

## [1.2.3] - 2026-12-20

### Changed
- Rewrote `README.md` and `README.en.md` as 100% self-contained single-page references for `npmjs.org` with zero relative markdown links; deep-dive links point directly to absolute public repository URLs.
- Excluded maintainer-only `docs/` files (including release SOP) from the published npm tarball (`package.json` `files`).
- Removed internal mirror URLs, secret-file paths, and internal issue identifiers from public documentation and changelog entries.
- Prepared repository documentation and packaging hygiene for public open-source visibility on CNB.

### Added
- Public-hygiene and zero-relative-README checks in `scripts/docs-check.mjs` (`pnpm docs:check`).
- Added `docs/` to the forbidden tarball prefix list in `scripts/package-check.mjs`.

## [1.2.2] - 2026-12-20

### Added
- Bilingual user documentation suite (`README.md`, `README.en.md`, `docs/guide.md`, `docs/tools.md`, `docs/architecture-and-security.md`), maintainer release SOP (`docs/release-process.md`), and `CHANGELOG.md`.
- Automated `scripts/docs-check.mjs` gate (`pnpm docs:check`) wired into `.cnb.yml` (`push`, `pull_request`, and `tag_push`).

### Changed
- Aligned version `1.2.2` across `package.json`, `Cargo.toml`, `Cargo.lock`, and `CHANGELOG.md`.

## [1.2.1] - 2026-12-20

### Fixed
- Wired CI secret injection for `NPM_TOKEN` in the global `npmjs.org` publish stage (`a3836ec`).

### Released
- Verified live dual-registry publish to global `https://www.npmjs.com/package/dsh-token-stride`.

## [1.2.0] - 2026-12-20

### Changed
- Converted all 6 disk-backed N-API calls (`scan_workspace_json`, `outline_files_json`, `read_symbols_json`, `context_pack_json`, `batch_read_json`, `batch_edit_json`) to non-blocking libuv `AsyncTask` workers in ABI v5 (`7cbb4d7`).
- Removed dead `search_workspace_json` export from N-API surface and added `invalidate_workspace_cache`.
- Configured `.cnb.yml` npm publish pipeline and `--npm-global` checks in `scripts/package-check.mjs`.

### Added
- Real DSH `0.3.0-rc.4` integration tests (`test/dsh-real-integration.test.ts`) and isolated temp `DSH_HOME` CLI E2E verification (`scripts/test-dsh-e2e.mjs`).

## [1.1.0] - 2026-12-20

### Security
- Hardened `stride_dispatch` with session `hiddenTools` whitelist enforcement and `exec.agent` scope resolution (`2e54b10`).
- Made `resolveWorkspacePolicy` fail-closed (writable only on `workspace-write` / `danger-full-access`).
- Added ancestor-by-ancestor `ensure_no_symlink_components` check, pre-rename TOCTOU symlink re-check in `batch.rs`, and extended `is_credential_path` firewall.
- Guarded frozen `ToolExecutionResult` in `tryReplaceTextContent` and auto-released Native tool restrictions on `tools:ptc-only` scopes.

### Changed
- Split N-API `hot` and `disk` mutexes, added 5s TTL `WorkspaceIndexCache`, capped session maps (`MAX_SESSIONS = 32`) and `inflightStart` (`256`), and upgraded `ast.rs` to a brace/string/comment state machine.

## [1.0.1] - 2026-12-19

### Fixed
- Handled Rust generic `impl<T>` outline signatures in `ast.rs` (`e4cb1cf`).
- Added clear native addon loader diagnostics in `src/native.ts`.
- Added full Cordis E2E acceptance suite (`test/acceptance.test.ts`).

## [1.0.0] - 2026-12-19

### Added
- Declarative batch primitives (`stride_batch_read`, `stride_batch_edit`) with full memory preflight, `expectedRevision` CAS, PID-scoped atomic rename, honest `effectState` reporting (`none | partial | committed`), and nearest-neighbor error recovery (`97db9b3`).

## [0.2.0] - 2026-12-19

### Added
- Zero-turn intent routing with monotonic allowlist unlocking, DSH control-plane protection (`CORE_TOOLS`), compact long-tail index, and `stride_dispatch` (`c33e056`).
- In-process Rust N-API workspace index and structural code tools (`stride_outline`, `stride_read_symbol`, `stride_context_pack`).

## [0.1.0] - 2026-12-19

### Added
- Initial Rust + N-API workspace (`stride-core` with `#![forbid(unsafe_code)]`, `stride-napi` with `catch_unwind`), session telemetry (`stride_telemetry`) and reproducible benchmark suite (`bench/run.mjs`) (`dfe24d4`).
- Shell/JSON output compaction with lossless `RefStore` overflow references (`stride_read_ref`) and cross-tool incremental read deduplication.
