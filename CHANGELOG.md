# Changelog

All notable changes to `dsh-token-stride` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.2] - 2026-12-20

### Added
- Complete bilingual user documentation suite: rewritten Chinese [README.md](./README.md) and new English [README.en.md](./README.en.md) for global npmjs.org users (CNB Issue #29).
- Detailed guides in [docs/guide.md](./docs/guide.md) (installation, all 7 config keys, recommended profiles, FAQ), [docs/tools.md](./docs/tools.md) (all 8 `stride_*` tools, error codes, `effectState`), and [docs/architecture-and-security.md](./docs/architecture-and-security.md) (Mermaid diagram, hard limits, security controls, capability boundaries).
- Mandatory 6-step release SOP in [docs/release-process.md](./docs/release-process.md) prohibiting ad-hoc publishing.
- Automated `scripts/docs-check.mjs` gate (`pnpm docs:check`) wired into `.cnb.yml` (`push`, `pull_request`, and `tag_push`).
- Included `README.en.md`, `CHANGELOG.md`, and `docs/**/*.md` in npm package `files`.

### Changed
- Aligned version `1.2.2` across `package.json`, `Cargo.toml`, `Cargo.lock`, and `CHANGELOG.md`.

## [1.2.1] - 2026-12-20

### Fixed
- Wired stage-level `imports` of the organization secret file `npm.yml` into `.cnb.yml` `publish package to global npmjs.org`, resolving the missing `NPM_TOKEN` in `v1.2.0` (`a3836ec`).

### Released
- Verified live dual-registry publish to both CNB npm and global `https://www.npmjs.com/package/dsh-token-stride`.

## [1.2.0] - 2026-12-20

### Changed
- Converted all 6 disk-backed N-API calls (`scan_workspace_json`, `outline_files_json`, `read_symbols_json`, `context_pack_json`, `batch_read_json`, `batch_edit_json`) to non-blocking libuv `AsyncTask` workers in ABI v5 (`7cbb4d7`).
- Removed dead `search_workspace_json` export from N-API surface and added `invalidate_workspace_cache`.
- Configured `.cnb.yml` dual-registry npm publish pipeline and `--npm-global` checks in `scripts/package-check.mjs`.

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
- Phase 4 batch primitives (`stride_batch_read`, `stride_batch_edit`) with full memory preflight, `expectedRevision` CAS, PID-scoped atomic rename, honest `effectState` reporting (`none | partial | committed`), and nearest-neighbor error recovery (`97db9b3`).

## [0.2.0] - 2026-12-19

### Added
- Phase 2 zero-turn intent routing with monotonic allowlist unlocking, DSH control-plane protection (`CORE_TOOLS`), compact long-tail index, and `stride_dispatch` (`c33e056`).
- Phase 3 in-process Rust N-API workspace index and structural code tools (`stride_outline`, `stride_read_symbol`, `stride_context_pack`).

## [0.1.0] - 2026-12-19

### Added
- Initial Rust + N-API workspace (`stride-core` with `#![forbid(unsafe_code)]`, `stride-napi` with `catch_unwind`), Phase 0 session telemetry (`stride_telemetry`) and reproducible benchmark suite (`bench/run.mjs`) (`dfe24d4`).
- Phase 1 Shell/JSON output compaction with lossless `RefStore` overflow references (`stride_read_ref`) and cross-tool incremental read deduplication.
