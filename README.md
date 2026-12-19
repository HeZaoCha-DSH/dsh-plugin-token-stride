# dsh-token-stride

High-performance Rust + N-API token-efficiency, output compaction, zero-turn routing, structural code intelligence, and atomic declarative batch plugin for DeepSeek Harness (`^0.3.0-rc.2`).

## Install

Global npmjs.org (once published with `NPM_TOKEN`):

```sh
dsh plugin --profile <name> add dsh-token-stride
```

CNB npm mirror (internal / private registry):

```sh
dsh plugin --profile <name> add dsh-token-stride --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

## Architecture

- **Rust pure core (`crates/stride-core`)**: `#![forbid(unsafe_code)]`, `unwrap_used = "deny"`, owning telemetry aggregation, Shell/JSON output compaction with lossless overflow references, cross-tool diff read-dedup, multi-signal zero-turn routing with DSH control-plane protection, ancestor-safe symlink & credential firewall, TTL workspace index cache, brace-state-machine outline/symbol extraction, and atomic preflight batch editing with honest `effectState` reporting and nearest-neighbor error recovery.
- **Non-blocking N-API bridge (`crates/stride-napi`, ABI v5)**:
  - Split `hot` (in-memory telemetry/compaction/dedup/routing) and `disk` (`Arc<Mutex<WorkspaceIndexCache>>`) locks.
  - All disk-backed methods (`scan_workspace_json`, `outline_files_json`, `read_symbols_json`, `context_pack_json`, `batch_read_json`, `batch_edit_json`) run as libuv `AsyncTask` workers so the Node.js event loop and DSH SSE streaming never stall.
  - Every FFI entry point is wrapped in `std::panic::catch_unwind`.
- **Cordis shell (`src/`)**: thin TypeScript lifecycle & DSH host hook integration with fail-closed `sandboxPolicy`, `stride_dispatch` hidden-tool whitelist, frozen `ToolExecutionResult` guard, and PTC-only safe teardown.

## Dual-Registry Release Pipeline (`.cnb.yml`)

Tagging `v<x.y.z>` (matching `package.json`) triggers `.cnb.yml`:
1. Runs full Rust (`fmt`, `clippy -D warnings`, `test`) and TypeScript (`build`, `typecheck`, `lint`, `test`, `bench`, `package:check -- --require-native --npm-global`) gates.
2. Publishes automatically to CNB npm using `${CNB_TOKEN}`.
3. Publishes automatically to global `https://registry.npmjs.org/` when an npm Automation Token is configured as the `NPM_TOKEN` secret in CNB repository settings (set `REQUIRE_NPM_PUBLISH=1` to fail the pipeline if missing).

## Build & Verify

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm bench
pnpm release:check
pnpm test:dsh-e2e
```
