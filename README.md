# dsh-token-stride

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![DSH Compatibility](https://img.shields.io/badge/dsh-%5E0.3.0--rc.2-008672.svg)](./package.json)
[![Node](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933.svg)](./package.json)

[English Documentation](./README.en.md) · [使用与配置指南](./docs/guide.md) · [工具参考](./docs/tools.md) · [架构与安全](./docs/architecture-and-security.md) · [发版规范 SOP](./docs/release-process.md) · [变更日志](./CHANGELOG.md)

面向 **DeepSeek Harness (`^0.3.0-rc.2`)** 的进程内 **Rust + N-API** 插件：在不改变宿主协议与模型安全边界的前提下，通过输出无损压缩、跨工具增量去重、零回合意图路由、结构化代码情报以及带预检的原子批量编辑，显著降低 Token 消耗并减少工具往返回合。

> [!IMPORTANT]
> 当前 npm 发行包仅预置 **`linux-x64`** 原生动态库（`native/linux-x64/stride_core.node`）。Windows 与 macOS 用户请先按[本地源码构建](./docs/guide.md#windows--macos-本地构建)执行 `pnpm build:native`；若平台缺少对应 `.node` 文件，插件会明确报错并提示构建命令，不会静默降级。

---

## 核心收益与基准数据

以下数据由仓库内置可复现基准测试 `pnpm bench`（[bench/run.mjs](./bench/run.mjs)）在当前版本实测输出：

| 场景 | 原始字节 | 处理后字节 | 节省比例 |
| :--- | ---: | ---: | ---: |
| `phase1-shell-test-compaction`（240 条测试通过 + 1 条失败） | 8,931 B | 330 B | **96.3%** |
| `phase1-mcp-json-summary`（120 条 MCP JSON 载荷） | 54,741 B | 1,581 B | **97.1%** |
| `phase1-read-dedup-unchanged`（重复读取未改动文件） | 8,929 B | 131 B | **98.5%** |
| `phase1-read-dedup-small-edit-diff`（小幅修改后的增量 diff） | 8,933 B | 524 B | **94.1%** |
| `phase2-zero-turn-routing-60-tools`（60 个工具零回合路由，按 600B/schema 估算） | 36,000 B | 6,889 B | **80.9%** |
| `phase3-ast-outline-vs-full-read`（40 个函数的 TS 文件大纲 vs 全文） | 5,619 B | 2,822 B | **49.8%** |
| **合计（6 项基准）** | **123,153 B** | **12,277 B** | **90.0%** |

> 说明：基准脚本衡量的是**工具输出 / Schema 字节压缩率**，并不等同于真实业务会话中的计费 Token 降幅；实际节省比例取决于仓库规模、工具数量与宿主提示缓存命中率。

---

## 快速安装

### 1. 全球 npmjs.org（推荐）

```sh
dsh plugin --profile <name> add dsh-token-stride
```

### 2. CNB 内部 npm 制品库（镜像 / 内网）

```sh
dsh plugin --profile <name> add dsh-token-stride --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/
```

### 3. 本地源码构建（Windows / macOS 或二次开发）

```sh
git clone https://cnb.cool/he.zaocha/Harness-Agent/token-stride.git
cd token-stride
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile <name> add .
```

### 升级与卸载

```sh
# 升级到最新版本
dsh plugin --profile <name> add dsh-token-stride@latest

# 卸载插件
dsh plugin --profile <name> remove dsh-token-stride

# 验证宿主已加载配置（以隔离测试为准）
dsh --profile <name> --dump-config
```

Desktop / Web / TUI 差异与 Windows/macOS 原生模块说明见 [docs/guide.md](./docs/guide.md)。

---

## 注册工具速查（8 个）

| 工具名 | 开关控制 | 作用 |
| :--- | :--- | :--- |
| `stride_read_ref` | 始终注册 | 分页或按关键词回读压缩后的溢出引用（如 `ref:out-001`） |
| `stride_telemetry` | 始终注册 | 查看当前会话的 Token、缓存命中率、节省字节与工具延迟排行 |
| `stride_dispatch` | `enableZeroTurnRouting` | 在当前回合直接调用长尾索引中被隐藏的工具（受白名单保护） |
| `stride_outline` | `enableCodeTools` | 并发提取最多 20 个文件的导入、类/函数签名、行号范围与内容版本 hash |
| `stride_read_symbol` | `enableCodeTools` | 按符号名精确读取函数/类/结构体源码及行号 |
| `stride_context_pack` | `enableCodeTools` | 单回合侦察：关键词检索 + 排序 Top 文件 + 受预算约束的大纲与片段 |
| `stride_batch_read` | `enableCodeTools` | 单回合批量读取最多 32 个文件（符号或行范围），支持预算截断与路径纠错建议 |
| `stride_batch_edit` | `enableCodeTools` | 先全量预检再原子提交最多 64 处精确替换，支持 `expectedRevision` CAS 与诚实 `effectState` |

详细参数 Schema、返回结构、错误码及示例见 [docs/tools.md](./docs/tools.md)。

---

## 配置项速查（7 项）

所有配置项定义在 [src/config.ts](./src/config.ts)：

| 配置键 | 类型与范围 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enableTelemetry` | `boolean` | `true` | 记录每会话 Token、缓存命中率与工具耗时指标 |
| `enableCompaction` | `boolean` | `true` | 压缩冗长 Shell 日志与大型 JSON MCP 输出，并保存无损溢出引用 |
| `enableReadDedup` | `boolean` | `true` | 重复读取未改动文件时返回占位提示；小幅修改时返回增量 diff |
| `enableZeroTurnRouting` | `boolean` | `true` | 按用户意图回合内挂载工具，并将长尾工具折叠为紧凑单行索引 |
| `enableCodeTools` | `boolean` | `true` | 注册进程内 Rust N-API 代码大纲、符号读取、上下文打包与批量读写工具 |
| `shellMaxBytes` | `integer` (`512`–`65536`) | `4096` | 触发 Shell 输出压缩的字节阈值 |
| `jsonMaxBytes` | `integer` (`512`–`65536`) | `4096` | 触发 JSON MCP 输出摘要的字节阈值 |

---

## 文档导航

- **[README.en.md](./README.en.md)**：英文主文档（面向 npmjs.org 全球用户）。
- **[docs/guide.md](./docs/guide.md)**：安装、升级/卸载、7 项配置详解、推荐配置档与常见问题排查。
- **[docs/tools.md](./docs/tools.md)**：8 个 `stride_*` 工具完整契约、错误码与 `effectState` 语义。
- **[docs/architecture-and-security.md](./docs/architecture-and-security.md)**：Mermaid 架构图、资源/内存上限、安全防护机制与已知能力边界。
- **[docs/release-process.md](./docs/release-process.md)**：强制 6 步标准化发版 SOP（**严禁无流程随意发布**）。
- **[CHANGELOG.md](./CHANGELOG.md)**：自 `v0.1.0` 至当前版本的完整变更历史与 CNB Issue 溯源。

---

## 安全与平台说明

- `crates/stride-core` 强制 `#![forbid(unsafe_code)]` 且工作区启用 `unwrap_used = "deny"`。
- 磁盘 I/O 操作通过 N-API ABI v5 的 libuv `AsyncTask` 在后台线程池执行，避免阻塞 Node.js 事件循环与 DSH SSE 流式输出。
- 内置祖先逐级 symlink 检查与凭证路径防火墙（`.env*`、`.npmrc`、`.aws/`、`.ssh/`、`*.pem`/`*.key` 等）。
- `stride_batch_edit` 采用 **fail-closed** 沙箱策略：仅 `workspace-write` / `danger-full-access` 模式允许写入。
- 详细边界与非目标（如纯 Rust 词法大纲而非 tree-sitter CST、npm 包仅预置 `linux-x64` 二进制等）请参阅 [docs/architecture-and-security.md](./docs/architecture-and-security.md)。

## 开源许可

[MIT](./LICENSE) © HeZaoCha
