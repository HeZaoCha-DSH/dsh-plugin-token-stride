# dsh-token-stride

> **双仓同步开源 / Dual-Repository**: [GitHub (HeZaoCha-DSH/dsh-plugin-token-stride)](https://github.com/HeZaoCha-DSH/dsh-plugin-token-stride) · [CNB 国内高速仓](https://cnb.cool/he.zaocha/Harness-Agent/token-stride) · [npm (dsh-token-stride)](https://www.npmjs.com/package/dsh-token-stride)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/dsh-%5E0.3.0--rc.2-008672.svg)](https://www.npmjs.com/package/dsh-token-stride)
[![Node](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933.svg)](https://www.npmjs.com/package/dsh-token-stride)

[English README](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/README.en.md) · [详细配置指南](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/guide.md) · [工具契约详情](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/tools.md) · [架构与安全](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/docs/architecture-and-security.md) · [变更日志](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/CHANGELOG.md)

面向 **DeepSeek Harness (`^0.3.0-rc.2`)** 的进程内 **Rust + N-API** 插件：在不改变宿主协议与模型安全边界的前提下，通过输出无损压缩、跨工具增量去重、零回合意图路由、结构化代码情报以及带预检的原子批量编辑，显著降低 Token 消耗并减少工具往返回合。

> **平台支持说明**：npm 发行包预置 **`win32-x64`**、**`linux-x64`** 与 **`linux-arm64`** 三个平台的 Rust N-API 原生动态库，开箱即用；其他平台（如 macOS `darwin-arm64` / `darwin-x64`）会自动平滑回退到零依赖纯 JS 运行时（功能与安全边界一致，零崩溃），并可在本地执行 `pnpm build:native` 启用原生加速。当前生效后端可通过 `stride_telemetry` 的 `runtime.backend`（`"native"` 或 `"js-fallback"`）查看。

---

## 快速安装

### 环境要求

- DeepSeek Harness：`^0.3.0-rc.2`（已在 `0.3.0-rc.4` 完成真实集成与 CLI 端到端验证）
- Node.js：`^22.19.0 || >=24.0.0`
- 本地源码构建额外需要：Rust `>=1.100.1`（`edition = "2024"`）与 pnpm

### 从 npmjs.org 安装（推荐，Windows / Linux 开箱即用）

```sh
dsh plugin --profile <name> add dsh-token-stride
```

### Windows / macOS 本地源码构建

```sh
git clone https://cnb.cool/he.zaocha/Harness-Agent/token-stride.git
cd token-stride
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile <name> add .
```

### 升级、卸载与验证

```sh
# 升级到最新正式版
dsh plugin --profile <name> add dsh-token-stride@latest

# 卸载插件
dsh plugin --profile <name> remove dsh-token-stride

# 验证宿主已加载插件配置
dsh --profile <name> --dump-config
```

---

## 配置项（全部 7 项）

可在 DSH Profile 配置的 `token-stride` 节点下按需覆盖：

| 配置键 | 类型与范围 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enableTelemetry` | `boolean` | `true` | 记录每会话 Token、缓存命中率与工具耗时指标 |
| `enableCompaction` | `boolean` | `true` | 压缩冗长 Shell 日志与大型 JSON MCP 输出，并保存无损溢出引用 |
| `enableReadDedup` | `boolean` | `true` | 重复读取未改动文件时返回占位提示；小幅修改时返回增量 diff |
| `enableZeroTurnRouting` | `boolean` | `true` | 按用户意图回合内挂载工具，并将长尾工具折叠为紧凑单行索引 |
| `enableCodeTools` | `boolean` | `true` | 注册进程内 Rust N-API 代码大纲、符号读取、上下文打包与批量读写工具 |
| `shellMaxBytes` | `integer` (`512`–`65536`) | `4096` | 触发 Shell 输出压缩的 UTF-8 字节阈值 |
| `jsonMaxBytes` | `integer` (`512`–`65536`) | `4096` | 触发 JSON MCP 输出摘要的 UTF-8 字节阈值 |

### 推荐配置示例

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

## 注册工具（全部 8 个）

所有磁盘型工具均通过 N-API ABI v5 的 libuv `AsyncTask` 在后台线程池执行，避免阻塞 Node.js 事件循环与 DSH SSE 流式输出。

| 工具名 | 开关控制 | 核心参数 | 作用与返回值说明 |
| :--- | :--- | :--- | :--- |
| `stride_read_ref` | 始终注册 | `refId`, `offsetLine?` (`1`), `limitLines?` (`120`), `keyword?` | 分页或按关键词回读被压缩保存的溢出引用（如 `ref:out-001`） |
| `stride_telemetry` | 始终注册 | 无 (`{}`) | 返回会话 Token、缓存命中率、节省字节与 Top-5 工具耗时/字节统计 |
| `stride_dispatch` | `enableZeroTurnRouting` | `name`, `args?` | 回合内直接调用当前会话长尾索引中隐藏的工具（受白名单保护） |
| `stride_outline` | `enableCodeTools` | `paths`（最多 20 个相对路径） | 提取导入、类/函数签名、起止行号与内容版本 hash（`revision`） |
| `stride_read_symbol` | `enableCodeTools` | `path`, `symbols` | 按符号名精确读取函数/类/结构体/`impl<T>` 代码块及行号 |
| `stride_context_pack` | `enableCodeTools` | `query`, `subPath?`, `maxTokens?` (`2000`, `256`–`16384`) | 单回合侦察：关键词检索、排序 Top-6 文件并返回预算内大纲与片段 |
| `stride_batch_read` | `enableCodeTools` | `items`（最多 32 项）, `maxTotalBytes?` (`65536`, `1024`–`262144`) | 单回合批量读取（符号或行范围），支持预算截断与近似路径纠错建议 |
| `stride_batch_edit` | `enableCodeTools` | `edits`（`1`–`64` 条 `{ path, oldText, newText, expectedRevision? }`） | 先全量预检再以同目录临时文件 + `fs::rename` 原子提交，返回 `effectState` 与 `receipts` |

### `stride_batch_edit` 的 `effectState` 语义

- **`"none"`**：预检失败或首个文件提交前失败，**未修改任何文件**；可按 `errorCode` / `recoveryHint` / `suggestions` 修正后重试。
- **`"partial"`**：多文件提交阶段中途失败；**务必核对 `receipts`**，列表中文件已落盘，切勿盲目整批重试。
- **`"committed"`**：全部文件已原子提交成功。

### 常见错误码

| 错误码 | 含义 |
| :--- | :--- |
| `POLICY_DENIED` | 只读沙箱策略拒绝写入、路径逃逸工作区根目录，或检测到 symlink 组件 |
| `CREDENTIAL_DENIED` | 命中凭证路径防火墙（`.env*`、`.npmrc`、`.aws/`、`.ssh/`、`*.pem`/`*.key` 等） |
| `DISPATCH_DENIED` | 目标工具不在当前会话的隐藏长尾索引中 |
| `REVISION_CONFLICT` | 文件实际 hash 与 `expectedRevision` 不一致（附带当前 `revision`） |
| `MATCH_NOT_FOUND` | `oldText` 未找到（附带最接近行片段 `recoveryHint`） |
| `AMBIGUOUS_MATCH` | `oldText` 命中超过 1 处（需补充上下文以唯一匹配） |

---

## 实测基准数据

由仓库内可复现基准脚本 `pnpm bench` 实测输出（对比原始输出 / Schema 与处理后的 UTF-8 字节数）：

| 测试场景 | 原始字节 | 处理后字节 | 节省比例 |
| :--- | ---: | ---: | ---: |
| Shell 测试失败日志压缩（240 通过 + 1 失败） | 8,931 B | 330 B | **96.3%** |
| 大型 MCP JSON 载荷摘要（120 条记录） | 54,741 B | 1,581 B | **97.1%** |
| 重复读取未改动文件去重 | 8,929 B | 131 B | **98.5%** |
| 小幅修改后的增量行级 diff | 8,933 B | 524 B | **94.1%** |
| 60 个工具零回合路由（按 600B/schema 估算） | 36,000 B | 6,889 B | **80.9%** |
| 40 函数 TS 文件大纲 vs 全文读取 | 5,619 B | 2,822 B | **49.8%** |
| **合计（6 项基准）** | **123,153 B** | **12,277 B** | **90.0%** |

> 说明：基准衡量的是**工具输出与 Schema 字节压缩率**，并不等同于所有业务会话的计费 Token 降幅；实际收益取决于仓库规模、工具数量与宿主提示缓存命中率。

---

## 安全与能力边界

- **Rust 内存与 FFI 安全**：核心库强制 `#![forbid(unsafe_code)]`，工作区启用 `unwrap_used = "deny"`，所有 N-API 入口经 `std::panic::catch_unwind` 保护。
- **Fail-Closed 沙箱策略**：`stride_batch_edit` 仅在宿主 `sandboxPolicy` 明确为 `workspace-write` 或 `danger-full-access` 时允许写入。
- **路径与凭证防火墙**：逐级检查祖先目录与目标 symlink，提交前再次复检（缓解 TOCTOU）；拦截 `.env*`、`.npmrc`、`.netrc`、`.pypirc`、`.git-credentials`、`kubeconfig`、`.aws/`、`.ssh/`、`*.pem`/`*.key`/`*.pfx`/`*.p12`/`*.jks`、`id_rsa`、`id_ed25519`、`credentials.json`、`secrets.json`。
- **控制面与满血模式兼容**：DSH 控制面与核心读写执行工具（`run_code`、`exit_plan_mode`、`ask_user_question`、`subagent`、`bash`、`pwsh`、`write`、`edit`、`apply_patch` 等）永久保留不被隐藏；检测到 `tools:ptc-only` 或跨插件满血模式（`Symbol.for('dsh.harness.fullPowerSessions')`）时自动解除工具限制、关闭只读去重并将压缩阈值放宽至 `32 KiB`。
- **能力边界**：代码大纲采用纯 Rust 词法/花括号状态机（支持 TS/JS、Rust、Python、Go、JSON，零 C 依赖、`< 1 ms` 解析延迟），并非完整 `tree-sitter` CST；跨文件写入为全量预检 + 单文件原子替换，而非 OS 级多文件事务。

---

## 常见问题（FAQ）

1. **macOS / 其他架构缺少预置 `.node` 会导致插件崩溃吗？**  
   不会。自 `v1.3.0` 起，npm 包已内置 `win32-x64`、`linux-x64`、`linux-arm64` 原生动态库；其他平台会自动回退至纯 JS 运行时，保持相同安全边界。如需原生 Rust 性能，可克隆仓库执行 `pnpm install --frozen-lockfile && pnpm build:native`。
2. **`stride_read_ref` 查不到较早的 `ref:out-xxx`？**  
   每会话 `RefStore` 采用 FIFO 淘汰，上限为 **64 条引用**或 **32 MiB**（单条最多保存 16 MiB），会话销毁时自动释放。
3. **`stride_batch_edit` 返回 `POLICY_DENIED`？**  
   请确认当前会话处于可写沙箱模式（`workspace-write` / `danger-full-access`），且目标路径不含 `..`、未越界、不经过 symlink。
4. **遇到问题在哪里反馈？**  
   请前往公开仓库 Issue 页面反馈：[dsh-token-stride Issues](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/issues)。

---

## 开源许可

[MIT](https://cnb.cool/he.zaocha/Harness-Agent/token-stride/-/blob/main/LICENSE) © HeZaoCha
