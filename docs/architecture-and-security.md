# 架构与安全说明

本文档说明 `dsh-token-stride` 的分层设计、内存/资源硬上限、安全防护机制以及诚实的能力边界。

---

## 1. 分层架构

```mermaid
flowchart LR
  subgraph Host["DSH 0.3 Host"]
    LLM["llm/stream Hook"]
    Inbox["agent/inbox/claimed & system-prompt/assemble"]
    Tools["tools/pre-execute & tools/result"]
    Sandbox["sandboxPolicy & Scope"]
  end

  subgraph Shell["Cordis TS Shell (src/)"]
    Plugin["src/plugin.ts (生命周期 / 8 工具注册 / Fail-Closed)"]
    Config["src/config.ts (7 项 Schemastery 配置)"]
    Loader["src/native.ts (平台加载器与类型契约)"]
  end

  subgraph NAPI["N-API ABI v5 (crates/stride-napi)"]
    Hot["HotState (同步内存锁: Telemetry / RefStore / Dedup / Router)"]
    Disk["libuv AsyncTask 线程池 (6 个磁盘任务 + 独立 Disk Mutex)"]
    Guard["catch_unwind FFI 边界保护"]
  end

  subgraph Core["Rust Pure Core (crates/stride-core)"]
    Safety["index.rs (symlink 逐级检查 / 凭证防火墙 / 5s TTL 索引)"]
    AST["ast.rs (大纲 / 符号 / 上下文打包)"]
    Batch["batch.rs (预检 + CAS + PID 临时文件原子提交)"]
    Compact["compact.rs / dedup.rs / router.rs / telemetry.rs"]
  end

  Host <--> Plugin
  Config --> Plugin
  Plugin --> Loader
  Loader <--> Guard
  Guard --> Hot
  Guard --> Disk
  Hot --> Compact
  Disk --> Safety
  Disk --> AST
  Disk --> Batch
```

### 为什么拆分 Hot / Disk 锁？
- **热路径（`HotState`）**：遥测记账、Shell/JSON 压缩、读取去重与意图路由全部为纯内存微秒级操作，不触碰文件系统。
- **磁盘路径（`WorkspaceIndexCache`）**：`scan_workspace_json`、`outline_files_json`、`read_symbols_json`、`context_pack_json`、`batch_read_json`、`batch_edit_json` 全部封装为 libuv `AsyncTask` 在后台线程执行，并与 `HotState` 锁彻底解耦，确保大仓库扫描或批量编辑不会阻塞 Node.js 事件循环及 DSH SSE 流式输出。
- 所有写入或 Shell 工具完成后会调用 `invalidateWorkspaceCache`，立即淘汰对应工作区的 5 秒 TTL 索引缓存。

---

## 2. 内存与规模硬上限

| 模块 | 限制项 | 上限值 | 源码位置 |
| :--- | :--- | :--- | :--- |
| `TelemetryStore` | 最大会话数 / 每会话工具键数 | `32` 会话 / `128` 工具键 | [telemetry.rs](../crates/stride-core/src/telemetry.rs) |
| `RefStore` | 最大会话数 / 每会话引用数 | `32` 会话 / `64` 条 | [compact.rs](../crates/stride-core/src/compact.rs) |
| `RefStore` | 每会话最大缓存 / 单条上限 | `32 MiB` / `16 MiB` | [compact.rs](../crates/stride-core/src/compact.rs) |
| `ReadDedupStore` | 最大会话数 / 每会话记录数 / 字节 | `32` 会话 / `48` 条 / `4 MiB` | [dedup.rs](../crates/stride-core/src/dedup.rs) |
| `WorkspaceIndexCache` | 缓存根目录数 / TTL | `8` 个根目录 / `5 s` | [index.rs](../crates/stride-core/src/index.rs) |
| `index.rs` | 单次索引最大文件数 | `4,096` 文件 | [index.rs](../crates/stride-core/src/index.rs) |
| `index.rs` | 单文件读取上限 / 搜索总扫描上限 | `2 MiB` / `32 MiB` | [index.rs](../crates/stride-core/src/index.rs) |
| `stride_outline` | 单次最大文件数 | `20` 文件 | [crates/stride-napi/src/lib.rs](../crates/stride-napi/src/lib.rs) |
| `stride_batch_read` | 单次最大项数 / 字节预算区间 | `32` 项 / `1 KiB`–`256 KiB` | [batch.rs](../crates/stride-core/src/batch.rs) |
| `stride_batch_edit` | 单次最大编辑条数 | `64` 条 | [batch.rs](../crates/stride-core/src/batch.rs) |
| `src/plugin.ts` | 会话路由缓存 / 进行中调用计时 Map | `32` 会话 / `256` 条 | [src/plugin.ts](../src/plugin.ts) |

默认跳过的索引目录：`.git`、`node_modules`、`target`、`dist`、`build`、`coverage`、`.venv`、`__pycache__`、`.dsh-ops`。

---

## 3. 安全防护机制

1. **内存与 FFI 安全**
   - `crates/stride-core` 顶部声明 `#![forbid(unsafe_code)]`。
   - 工作区级 Clippy 强制 `unwrap_used = "deny"`。
   - `crates/stride-napi` 每个导出函数与 `AsyncTask::compute` 均经由 `guard_ffi`（`std::panic::catch_unwind`）拦截 panic，防止拖垮宿主进程。
2. **路径与 Symlink 防护**
   - 拒绝空路径、`\0` 字节、相对路径 `..` 组件以及规范化后逃逸工作区根目录的路径。
   - `ensure_no_symlink_components` 使用 `fs::symlink_metadata` 逐级检查目标及其**全部祖先目录**，防止目录级 symlink 绕过。
   - `stride_batch_edit` 在 `fs::rename` 提交前执行二次 symlink 复检（缓解 TOCTOU 竞态）。
3. **凭证路径防火墙（`is_credential_path`）**
   - 拦截 `.env`、`.env.*`、`.npmrc`、`.netrc`、`.pypirc`、`.git-credentials`、`kubeconfig`。
   - 拦截 `.aws/` 与 `.ssh/` 目录下的文件。
   - 拦截 `*.pem`、`*.key`、`*.pfx`、`*.p12`、`*.jks`、`id_rsa`、`id_ed25519`、`credentials.json`、`secrets.json`。
4. **Fail-Closed 沙箱策略**
   - `resolveWorkspacePolicy` 仅在 `sandboxPolicy.resolve` 明确返回 `mode === 'workspace-write'` 或 `'danger-full-access'` 时允许 `stride_batch_edit` 写入；服务缺失或抛错时一律按只读拒绝。
5. **Dispatch 与控制面隔离**
   - `stride_dispatch` 强制校验目标工具存在于当前会话 `hiddenTools` 白名单中，并以 `exec.agent` 作用域解析目标工具。
   - DSH 控制面工具永久位于 `CORE_TOOLS`；检测到 `tools:ptc-only` 自动解除 Native 工具限制。
6. **冻结结果容错**
   - `tryReplaceTextContent` 检查 `Object.isFrozen(result)` 与 `Object.isFrozen(result.content)`，遇到不可变结果时安全跳过替换。
7. **发布凭证与 CI 供应链安全**
   - `.cnb.yml` 对所有外部下载二进制（`cargo-xwin v0.25.0`、`cargo-audit v0.23.0`）固定官方 SHA-256 摘要并在解压前执行 `sha256sum -c -` 校验。
   - 统一安全门禁 `scripts/security-check.mjs` 在 `push` / `pull_request` / `tag_push` 强制执行 `pnpm audit --prod --audit-level=high`、RustSec `cargo audit`、CI SHA-256 校验与生产依赖零安装脚本检查。
   - `.cnb.yml` 通过临时 `mktemp` 文件写入 `_authToken` 并配合 `trap 'rm -f "$TMP_NPMRC"' EXIT` 即时销毁；`NPM_TOKEN` 由 CI 秘钥注入在发布 stage 临时提供，严禁写入源码或 Git 配置。

---

## 4. 已知能力边界与设计取舍

- **词法/花括号状态机 AST（非 tree-sitter CST）**：为保持 100% 纯 Rust 构建、零 C 编译器跨平台摩擦及 `< 1 ms` 解析延迟，`ast.rs` 使用支持跳过 `//`、`/* */`、`'...'`、`"`、`\` 转义与反引号模板字符串的词法状态机（支持 TS/JS、Rust、Python、Go、JSON）。对于极度复杂的宏或嵌套语法，行号边界可能不如完整 CST 精确。
- **跨文件非 OS 级事务**：`stride_batch_edit` 对单文件通过“同目录临时文件 + `fs::rename`”原子替换，对多文件通过“全量内存预检”消除绝大多数中途失败；但若在阶段二提交中途遭遇操作系统级 I/O 失败或权限变更，已提交文件不会自动回滚，而是如实返回 `effectState: "partial"` 与 `receipts` 列表。
- **发行包预置平台**：CI 自动交叉编译并打包 **`win32-x64`**、**`linux-x64`** 与 **`linux-arm64`** 三个平台的 `stride_core.node`；未预置平台（如 macOS）自动平滑回退到零依赖纯 JS 运行时（`src/fallback-runtime.ts`，保持同等安全边界），可在本地执行 `pnpm build:native` 启用原生加速。
- **仓库与包可见性**：源码仓库与 npm 发行包（`https://www.npmjs.com/package/dsh-token-stride`）均面向开源用户公开提供。

返回 [中文首页](../README.md) · 查看 [工具参考](./tools.md) · 查看 [标准化发版 SOP](./release-process.md)
