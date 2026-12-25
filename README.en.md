# dsh-token-stride

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/dsh-%5E0.3.0--rc.2-008672.svg)](https://www.npmjs.com/package/dsh-token-stride)
[![Node](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933.svg)](https://www.npmjs.com/package/dsh-token-stride)

[中文 README](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/README.md) · [Guide (ZH)](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/guide.md) · [Tools Reference (ZH)](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/tools.md) · [Architecture & Security (ZH)](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/architecture-and-security.md) · [Changelog](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/CHANGELOG.md)

In-process **Rust + N-API** plugin for **DeepSeek Harness (`^0.3.0-rc.2`)** that cuts token usage and tool round-trips through lossless output compaction, cross-tool incremental read deduplication, zero-turn intent routing, structural code intelligence, and preflighted atomic batch editing.

> **Platform Support**: The npm package ships prebuilt Rust N-API addons for **`win32-x64`**, **`linux-x64`**, and **`linux-arm64`** out of the box. Other platforms (such as macOS `darwin-arm64` / `darwin-x64`) automatically fall back to a zero-dependency pure-JS runtime with identical security boundaries (zero crashes); run `pnpm build:native` locally to enable native acceleration. Check `runtime.backend` (`"native"` or `"js-fallback"`) in `stride_telemetry`.

---

## Install

### Requirements

- DeepSeek Harness: `^0.3.0-rc.2` (verified against `0.3.0-rc.4`)
- Node.js: `^22.19.0 || >=24.0.0`
- Local source builds additionally require Rust `>=1.100.1` (`edition = "2024"`) and pnpm

### From npmjs.org (Recommended, Windows & Linux ready out of the box)

```sh
dsh plugin --profile <name> add dsh-token-stride
```

### Build from Source (Windows / macOS)

```sh
git clone https://cnb.cool/he.zaocha/Harness-Agent/token-stride.git
cd token-stride
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile <name> add .
```

### Upgrade, Uninstall & Verify

```sh
dsh plugin --profile <name> add dsh-token-stride@latest
dsh plugin --profile <name> remove dsh-token-stride
dsh --profile <name> --dump-config
```

---

## Configuration (All 7 Keys)

Override under the `token-stride` section of your DSH profile config:

| Key | Type & Range | Default | Description |
| :--- | :--- | :--- | :--- |
| `enableTelemetry` | `boolean` | `true` | Track per-session token, cache hit ratio, and tool latency metrics |
| `enableCompaction` | `boolean` | `true` | Compact noisy shell logs and large JSON MCP payloads with lossless overflow refs |
| `enableReadDedup` | `boolean` | `true` | Deduplicate repeated reads and emit incremental diffs for small edits |
| `enableZeroTurnRouting` | `boolean` | `true` | Pre-mount intent-matched tools in-turn and fold long-tail tools into a compact index |
| `enableCodeTools` | `boolean` | `true` | Register in-process Rust N-API outline, symbol, context-pack, and batch tools |
| `shellMaxBytes` | `integer` (`512`–`65536`) | `4096` | UTF-8 byte budget before compacting shell tool outputs |
| `jsonMaxBytes` | `integer` (`512`–`65536`) | `4096` | UTF-8 byte budget before summarizing JSON MCP outputs |

### Recommended Profile

```yaml
token-stride:
  enableTelemetry: true
  enableCompaction: true
  enableReadDedup: true
  enableZeroTurnRouting: true
  enableCodeTools: true
  shellMaxBytes: 4096
  jsonMaxBytes: 4096
```

---

## Registered Tools (All 8)

All disk-backed tools run on libuv `AsyncTask` workers (N-API ABI v5) so the Node.js event loop and DSH SSE streaming never stall.

| Tool | Controlled By | Key Parameters | Summary |
| :--- | :--- | :--- | :--- |
| `stride_read_ref` | Always registered | `refId`, `offsetLine?` (`1`), `limitLines?` (`120`), `keyword?` | Page or keyword-filter a compacted overflow reference (e.g. `ref:out-001`) |
| `stride_telemetry` | Always registered | none (`{}`) | Return session token, cache hit ratio, bytes saved, and top-5 tool stats |
| `stride_dispatch` | `enableZeroTurnRouting` | `name`, `args?` | Directly call a hidden long-tail indexed tool in-turn (session whitelist enforced) |
| `stride_outline` | `enableCodeTools` | `paths` (up to 20 relative paths) | Extract imports, symbols, line ranges, and content revision hashes |
| `stride_read_symbol` | `enableCodeTools` | `path`, `symbols` | Read exact symbol bodies (`function`, `class`, `struct`, `impl<T>`) with line numbers |
| `stride_context_pack` | `enableCodeTools` | `query`, `subPath?`, `maxTokens?` (`2000`, `256`–`16384`) | Single-turn workspace search + top-6 ranked files + budgeted outlines/snippets |
| `stride_batch_read` | `enableCodeTools` | `items` (up to 32), `maxTotalBytes?` (`65536`, `1024`–`262144`) | Read multiple files (symbols or line ranges) with byte budget and nearest-path hints |
| `stride_batch_edit` | `enableCodeTools` | `edits` (`1`–`64` `{ path, oldText, newText, expectedRevision? }`) | Full preflight + atomic temp-file/rename commit returning `effectState` & `receipts` |

### `stride_batch_edit` `effectState` Semantics

- **`"none"`**: Preflight failed or commit aborted before the first file; **zero bytes written**.
- **`"partial"`**: Commit failed mid-way across multiple files; inspect **`receipts`** carefully and do not blindly retry the whole batch.
- **`"committed"`**: All edits committed atomically.

### Common Error Codes

| Code | Meaning |
| :--- | :--- |
| `POLICY_DENIED` | Read-only sandbox policy, path traversal outside workspace root, or symlink component rejected |
| `CREDENTIAL_DENIED` | Blocked by credential firewall (`.env*`, `.npmrc`, `.aws/`, `.ssh/`, `*.pem`/`*.key`, etc.) |
| `DISPATCH_DENIED` | Target tool is not in the current session's hidden long-tail index |
| `REVISION_CONFLICT` | File hash differs from `expectedRevision` (current `revision` included) |
| `MATCH_NOT_FOUND` | `oldText` not found (closest snippet provided in `recoveryHint`) |
| `AMBIGUOUS_MATCH` | `oldText` matched more than once; add surrounding context |

---

## Measured Benchmark Results

Measured with `pnpm bench` (UTF-8 byte reduction of tool outputs / schemas):

| Case | Raw Bytes | Output Bytes | Savings |
| :--- | ---: | ---: | ---: |
| Shell test failure log compaction (240 pass + 1 fail) | 8,931 B | 330 B | **96.3%** |
| Large MCP JSON payload summary (120 records) | 54,741 B | 1,581 B | **97.1%** |
| Unchanged repeated file read deduplication | 8,929 B | 131 B | **98.5%** |
| Small edit incremental line diff | 8,933 B | 524 B | **94.1%** |
| Zero-turn routing over 60 tools (~600 B/schema) | 36,000 B | 6,889 B | **80.9%** |
| 40-function TS outline vs full read | 5,619 B | 2,822 B | **49.8%** |
| **Total (6 cases)** | **123,153 B** | **12,277 B** | **90.0%** |

These numbers measure tool output / schema byte reduction, not guaranteed billing-token reduction on every workload. Actual savings depend on repo size, active tool count, and prompt cache hit rate.

---

## Security & Capability Boundaries

- **Rust safety**: `#![forbid(unsafe_code)]` in `stride-core`, workspace `unwrap_used = "deny"`, and `std::panic::catch_unwind` at every N-API boundary.
- **Fail-closed sandbox**: `stride_batch_edit` only allows writes when `sandboxPolicy` explicitly resolves to `workspace-write` or `danger-full-access`.
- **Path & credential firewall**: Ancestor-by-ancestor symlink checks plus pre-rename TOCTOU re-check; blocks `.env*`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `kubeconfig`, `.aws/`, `.ssh/`, `*.pem`/`*.key`/`*.pfx`/`*.p12`/`*.jks`, `id_rsa`, `id_ed25519`, `credentials.json`, and `secrets.json`.
- **Control-plane & Full-Power compatibility**: DSH control-plane and core execution/editing tools (`run_code`, `exit_plan_mode`, `ask_user_question`, `subagent`, `bash`, `pwsh`, `write`, `edit`, `apply_patch`, etc.) are never hidden; `tools:ptc-only` or cross-plugin Full-Power mode (`Symbol.for('dsh.harness.fullPowerSessions')`) automatically lifts restrictions, skips read dedup, and relaxes compaction budgets to `32 KiB`.
- **Boundaries**: Outlines use a pure-Rust lexical/brace state machine (TS/JS, Rust, Python, Go, JSON; zero C deps, `< 1 ms` latency) rather than a full `tree-sitter` CST. Multi-file edits use full memory preflight + per-file atomic rename rather than OS-level multi-file transactions.

---

## FAQ

1. **Will missing `.node` binaries on macOS or other architectures crash DSH?**  
   No. Since `v1.3.0`, npm ships prebuilt `win32-x64`, `linux-x64`, and `linux-arm64` addons, and other platforms automatically use the pure-JS fallback runtime with identical security boundaries. Clone the repo and run `pnpm install --frozen-lockfile && pnpm build:native` if you want native Rust speed locally.
2. **Earlier `ref:out-xxx` not found?**  
   `RefStore` uses per-session FIFO eviction capped at **64 entries** or **32 MiB** (16 MiB max per entry) and clears on session disposal.
3. **`stride_batch_edit` returns `POLICY_DENIED`?**  
   Verify the session runs in `workspace-write` or `danger-full-access` mode and the target path stays inside the workspace without `..` or symlinks.
4. **Where to report issues?**  
   Open an issue at [dsh-token-stride Issues](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/issues).

---

## License

[MIT](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/LICENSE) © HeZaoCha
