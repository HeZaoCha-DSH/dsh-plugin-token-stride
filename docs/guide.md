# 使用与配置指南

本文档面向 `dsh-token-stride` 的日常使用者与环境管理员，覆盖安装、配置、推荐场景配置档与常见问题排查。工具级参数与错误码请参阅 [docs/tools.md](./tools.md)。

---

## 1. 环境要求

| 依赖 | 最低要求 | 说明 |
| :--- | :--- | :--- |
| DeepSeek Harness (`dsh`) | `^0.3.0-rc.2` | 已在 `0.3.0-rc.4` 完成真实集成与 CLI E2E 验证 |
| Node.js | `^22.19.0 \|\| >=24.0.0` | 与 `package.json` 的 `engines.node` 一致 |
| 原生动态库 | `native/<platform>-<arch>/stride_core.node` | npm 包预置 `win32-x64`、`linux-x64`、`linux-arm64`；其他平台自动回退至纯 JS 运行时 |
| Rust（仅本地编译时需要） | `>=1.88`（`edition = "2024"`） | 仅 Windows / macOS 或二开构建 `.node` 时需要 |

---

## 2. 安装与验证

### 2.1 从 npmjs.org 安装（推荐）

```sh
dsh plugin --profile <name> add dsh-token-stride
```

### 2.2 macOS / 其他平台本地编译原生加速（可选）

npm 发行包已内置 **`win32-x64`**、**`linux-x64`** 与 **`linux-arm64`** 原生动态库；其他平台默认自动回退到零依赖纯 JS 运行时（零崩溃、相同安全边界）。如需在 macOS 等平台启用 Rust 原生加速，可按如下步骤构建：

```sh
git clone https://cnb.cool/he.zaocha/Harness-Agent/token-stride.git
cd token-stride
pnpm install --frozen-lockfile
pnpm build:native
pnpm build:ts
dsh plugin --profile <name> add .
```

### 2.3 验证加载结果

```sh
dsh --profile <name> --dump-config
```

确认输出中包含 `token-stride` 插件配置段。如果使用隔离环境测试，可参考 [scripts/test-dsh-e2e.mjs](../scripts/test-dsh-e2e.mjs) 通过独立临时 `DSH_HOME` 运行。

### 2.4 Desktop / Web / TUI 差异

- **CLI / TUI**：直接使用 `dsh plugin --profile <name> add ...` 安装后重启会话即可生效。
- **Desktop / Web**：在对应 Profile 下安装后，需刷新或重启该会话实例；插件遵循 `agent/disposed` 与 `session/disposed` 生命周期自动释放会话内存与原生句柄。
- 本插件为纯后台工具与 Hook 增强，不提供独立前端 UI 面板。

### 2.5 升级与卸载

```sh
# 升级到最新正式版
dsh plugin --profile <name> add dsh-token-stride@latest

# 指定版本回退
dsh plugin --profile <name> add dsh-token-stride@1.2.1

# 卸载
dsh plugin --profile <name> remove dsh-token-stride
```

---

## 3. 配置项详解（全部 7 项）

配置 Schema 定义在 [src/config.ts](../src/config.ts)，可在 DSH Profile 配置的 `token-stride` 节点下按需覆盖：

### `enableTelemetry`
- **类型**：`boolean`（默认：`true`）
- **作用**：在 `llm/stream` 与 `tools/result` 钩子中统计当前会话的 LLM 步数、输入/缓存/输出 Token、缓存命中率、工具耗时与字节节省量；数据保留在内存（最多 32 个会话，每会话最多 128 个工具键），可通过 `stride_telemetry` 查询。

### `enableCompaction`
- **类型**：`boolean`（默认：`true`）
- **作用**：对非 `stride_*` 工具的输出执行无损压缩：
  - 匹配 Shell 工具集合（`pwsh`、`bash`、`ops_bash`、`shell`、`run_command`）且超过 `shellMaxBytes` 时，剥离 ANSI 转义序列与 `\r` 进度刷新，按 `git diff` / 测试日志 / 编译器诊断 / 首尾截断策略压缩。
  - 其他工具输出若超过 `jsonMaxBytes` 且形如 JSON 对象/数组，执行结构摘要压缩。
  - 压缩前全文存入当前会话的 `RefStore`（上限 32 MiB / 64 条引用），返回 `ref:out-xxx`，随时可用 `stride_read_ref` 回读。

### `enableReadDedup`
- **类型**：`boolean`（默认：`true`）
- **作用**：对读取工具（`read`、`ops_inspect_local_file`、`ops_read_files`、`stride_read_symbol`、`stride_batch_read`）进行跨工具去重：
  - 若文件未变化且先前的工具结果仍在当前 LLM 上下文窗口（`liveCallIds`）内，返回简短未改动占位符。
  - 若仅有局部小幅修改（改动占比低于 25%），返回增量行级 diff。
  - 若旧结果已被上下文裁切，自动失效旧记录并返回全文，防止模型“幻觉引用”。

### `enableZeroTurnRouting`
- **类型**：`boolean`（默认：`true`）
- **作用**：监听 `agent/inbox/claimed` 与 `system-prompt/assemble`：
  - 永久保护 DSH 控制面工具（`run_code`、`exit_plan_mode`、`ask_user_question`、`subagent`、`subagent_fork`、`todo_write`、`create_goal`、`get_goal`、`update_goal`、`present`）与核心读/搜工具不被隐藏。
  - 按用户消息意图动态扩充允许工具集合（单调增长，友好适配 KV Cache）。
  - 将长尾工具折叠为紧凑单行索引，追加至系统提示 `token-stride:long-tail-index` 段（`order: 9500`），需要时通过 `stride_dispatch` 当回合直接调用。
  - 若检测到 `tools:ptc-only` 模式，自动解除 Native 工具列表限制并清空索引，避免与 PTC 冲突。

### `enableCodeTools`
- **类型**：`boolean`（默认：`true`）
- **作用**：注册 5 个进程内 Rust N-API 代码情报与批量操作工具：`stride_outline`、`stride_read_symbol`、`stride_context_pack`、`stride_batch_read`、`stride_batch_edit`。关闭后仅保留 `stride_read_ref`、`stride_telemetry` 及（视开关而定的）`stride_dispatch`。

### `shellMaxBytes`
- **类型**：`integer`（范围：`512`–`65536`，默认：`4096`）
- **作用**：触发 Shell 输出压缩的 UTF-8 字节阈值。数值越小压缩越激进，但模型更可能需要调用 `stride_read_ref` 补看细节。

### `jsonMaxBytes`
- **类型**：`integer`（范围：`512`–`65536`，默认：`4096`）
- **作用**：触发 JSON MCP 载荷摘要压缩的 UTF-8 字节阈值。

---

## 4. 推荐配置档

### 均衡默认（适合绝大多数编码任务）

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

### 极度省 Token 模式（工具极多 / 超长测试日志场景）

```yaml
token-stride:
  enableTelemetry: true
  enableCompaction: true
  enableReadDedup: true
  enableZeroTurnRouting: true
  enableCodeTools: true
  shellMaxBytes: 2048
  jsonMaxBytes: 2048
```

### 仅压缩与观测模式（不改变工具可见性与代码工具集）

```yaml
token-stride:
  enableTelemetry: true
  enableCompaction: true
  enableReadDedup: true
  enableZeroTurnRouting: false
  enableCodeTools: false
  shellMaxBytes: 6144
  jsonMaxBytes: 6144
```

---

## 5. 常见问题排查（FAQ）

### Q1：macOS / 其他架构缺少预置 `.node` 会崩溃吗？
不会。自 `v1.3.0` 起，npm 包已内置 `win32-x64`、`linux-x64`、`linux-arm64` 三个平台的 `stride_core.node`；其他平台会自动平滑回退到纯 JS 运行时，可通过 `stride_telemetry` 的 `runtime.backend`（`"native"` / `"js-fallback"`）确认。如需原生加速，请在对应系统执行：

```sh
pnpm install --frozen-lockfile
pnpm build:native
pnpm build:ts
```

构建完成后产物位于 `native/<platform>-<arch>/stride_core.node`。

### Q2：`stride_batch_edit` 返回 `POLICY_DENIED`？
可能原因有两个：
1. 当前会话沙箱策略不是 `workspace-write` 或 `danger-full-access`（`resolveWorkspacePolicy` 在异常或缺失策略时默认 **fail-closed** 为只读）。
2. 目标路径逃逸工作区根目录、包含 `..`、或是指向文件/祖先目录的 symlink。

### Q3：读取 `.env`、`.npmrc` 或 `*.pem` 时返回 `CREDENTIAL_DENIED`？
这是内置凭证路径防火墙的预期行为，用于防止模型误读或批量修改本地密钥文件。完整拦截规则见 [docs/architecture-and-security.md](./architecture-and-security.md)。

### Q4：为什么 `stride_read_ref` 查不到较早的 `ref:out-xxx`？
每个会话的 `RefStore` 采用 FIFO 淘汰，上限为 **64 条引用**或 **32 MiB**（单条最多存储 16 MiB），会话销毁后也会自动清理。

### Q5：在 Plan 模式或 PTC (`tools:ptc-only`) 模式下会不会隐藏关键工具导致死锁？
不会。DSH 控制面工具已永久加入 `CORE_TOOLS`；检测到 `tools:ptc-only` 时插件会立即释放 Native Allowlist 限制并清空长尾索引。

### Q6：为什么偶发工具输出没有被压缩替换？
若宿主返回的 `ToolExecutionResult` 或其 `content` 数组被 `Object.freeze`，插件的 `tryReplaceTextContent` 会安全跳过就地修改，保证不抛出 `TypeError` 导致工具执行失败。

---

## 相关文档

- 返回 [中文首页](../README.md) · [English README](../README.en.md)
- 查看 [8 个工具完整参考](./tools.md)
- 查看 [架构与安全说明](./architecture-and-security.md)
- 查看 [标准化发版 SOP](./release-process.md)
