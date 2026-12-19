# dsh-token-stride

High-performance Rust + N-API token-efficiency, output compaction, zero-turn routing, AST code intelligence, and declarative batch execution plugin for DeepSeek Harness (`^0.3.0-rc.2`).

## Install

```sh
dsh plugin --profile <name> add dsh-token-stride --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

## Architecture

- **Rust pure core (`crates/stride-core`)**: `#![forbid(unsafe_code)]`, `unwrap_used = "deny"`, owning telemetry aggregation, Shell/JSON output compaction, cross-tool diff read-dedup, multi-signal zero-turn routing, in-process file index + AST outline/symbol extraction, and atomic preflight batch editing + nearest-neighbor error recovery.
- **N-API bridge (`crates/stride-napi`)**: thin FFI wrapper with `std::panic::catch_unwind` isolation.
- **Cordis shell (`src/`)**: thin TypeScript lifecycle & DSH host hook integration.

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
pnpm package:check -- --require-native
```
