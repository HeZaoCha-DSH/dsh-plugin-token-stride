# dsh-token-stride

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/dsh-%5E0.3.0--rc.2-008672.svg)](./package.json)
[![Node](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933.svg)](./package.json)

[中文文档](./README.md) · [Guide (ZH)](./docs/guide.md) · [Tools Reference (ZH)](./docs/tools.md) · [Architecture & Security (ZH)](./docs/architecture-and-security.md) · [Release SOP (ZH)](./docs/release-process.md) · [Changelog](./CHANGELOG.md)

In-process **Rust + N-API** plugin for **DeepSeek Harness (`^0.3.0-rc.2`)** that cuts token usage and round-trips through lossless output compaction, cross-tool incremental read deduplication, zero-turn intent routing, structural code intelligence, and preflighted atomic batch editing.

> [!IMPORTANT]
> The published npm tarball currently ships a prebuilt **`linux-x64`** native addon (`native/linux-x64/stride_core.node`) only. On Windows or macOS, build the addon locally with `pnpm build:native`. If the binary for the current platform is missing, the plugin fails loudly with the exact build command instead of silently degrading.

---

## Measured Benchmark Results

Measured with the reproducible suite `pnpm bench` ([bench/run.mjs](./bench/run.mjs)):

| Case | Raw Bytes | Output Bytes | Savings |
| :--- | ---: | ---: | ---: |
| `phase1-shell-test-compaction` (240 passing + 1 failing test) | 8,931 B | 330 B | **96.3%** |
| `phase1-mcp-json-summary` (120 MCP JSON records) | 54,741 B | 1,581 B | **97.1%** |
| `phase1-read-dedup-unchanged` (unchanged re-read) | 8,929 B | 131 B | **98.5%** |
| `phase1-read-dedup-small-edit-diff` (small edit incremental diff) | 8,933 B | 524 B | **94.1%** |
| `phase2-zero-turn-routing-60-tools` (60 tools, ~600 B/schema) | 36,000 B | 6,889 B | **80.9%** |
| `phase3-ast-outline-vs-full-read` (40-function TS outline vs full) | 5,619 B | 2,822 B | **49.8%** |
| **Total (6 cases)** | **123,153 B** | **12,277 B** | **90.0%** |

These numbers measure tool output / schema byte reduction, not guaranteed billing-token reduction on arbitrary workloads. Real-world savings depend on repo size, active tool count, and prompt cache hit rate.

---

## Install

### Global npmjs.org (Recommended)

```sh
dsh plugin --profile <name> add dsh-token-stride
```

### CNB npm Mirror

```sh
dsh plugin --profile <name> add dsh-token-stride --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

### Build from Source (Windows / macOS or Development)

```sh
git clone https://cnb.cool/he.zaocha/Harness-Agent/token-stride.git
cd token-stride
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile <name> add .
```

### Upgrade / Uninstall / Verify

```sh
dsh plugin --profile <name> add dsh-token-stride@latest
dsh plugin --profile <name> remove dsh-token-stride
dsh --profile <name> --dump-config
```

---

## Registered Tools (8)

| Tool | Controlled By | Summary |
| :--- | :--- | :--- |
| `stride_read_ref` | Always registered | Page or keyword-filter a compacted overflow reference (e.g. `ref:out-001`) |
| `stride_telemetry` | Always registered | Return session token, cache hit ratio, bytes saved, and top-5 tool latency/bytes stats |
| `stride_dispatch` | `enableZeroTurnRouting` | Directly call a hidden long-tail indexed tool in-turn (session whitelist enforced) |
| `stride_outline` | `enableCodeTools` | Extract imports, symbols, line ranges, and content hashes for up to 20 files |
| `stride_read_symbol` | `enableCodeTools` | Read exact symbol bodies by name with line numbers and revision hash |
| `stride_context_pack` | `enableCodeTools` | Single-turn workspace search + ranked files + budgeted outlines/snippets |
| `stride_batch_read` | `enableCodeTools` | Read up to 32 files (symbols or line ranges) in one turn with byte budget and path suggestions |
| `stride_batch_edit` | `enableCodeTools` | Preflight and atomically apply up to 64 exact edits with optional `expectedRevision` CAS and honest `effectState` |

Full schemas, error codes, and `effectState` semantics are documented in [docs/tools.md](./docs/tools.md) (Chinese).

---

## Configuration (7 Keys)

Defined in [src/config.ts](./src/config.ts):

| Key | Type & Range | Default | Description |
| :--- | :--- | :--- | :--- |
| `enableTelemetry` | `boolean` | `true` | Track per-session token, cache hit ratio, and tool latency metrics |
| `enableCompaction` | `boolean` | `true` | Compact noisy shell logs and large JSON MCP payloads with lossless overflow refs |
| `enableReadDedup` | `boolean` | `true` | Deduplicate repeated reads and emit incremental diffs for small edits |
| `enableZeroTurnRouting` | `boolean` | `true` | Pre-mount intent-matched tools in-turn and fold long-tail tools into a compact index |
| `enableCodeTools` | `boolean` | `true` | Register in-process Rust N-API outline, symbol, context-pack, and batch tools |
| `shellMaxBytes` | `integer` (`512`–`65536`) | `4096` | Byte budget before compacting shell tool outputs |
| `jsonMaxBytes` | `integer` (`512`–`65536`) | `4096` | Byte budget before summarizing JSON MCP outputs |

---

## Architecture & Security Highlights

- **Pure-Rust core (`crates/stride-core`)**: `#![forbid(unsafe_code)]`, workspace `unwrap_used = "deny"`.
- **Non-blocking N-API ABI v5 (`crates/stride-napi`)**: split `hot` / `disk` locks; all 6 disk-backed operations run on libuv `AsyncTask` workers so Node.js event loops and DSH SSE streams stay responsive; every FFI entry point is wrapped in `catch_unwind`.
- **Fail-closed security**: ancestor-by-ancestor symlink rejection, extended credential firewall (`.env*`, `.npmrc`, `.aws/`, `.ssh/`, `*.pem`, `*.key`, etc.), read-only sandbox refusal for `stride_batch_edit`, and session whitelist checks for `stride_dispatch`.
- **Standardized releases**: no ad-hoc publishing. Every version follows the 6-step SOP in [docs/release-process.md](./docs/release-process.md), gated by `pnpm docs:check`, `pnpm release:check`, and dual-registry CNB pipelines (`.cnb.yml`).

## License

[MIT](./LICENSE) © HeZaoCha
