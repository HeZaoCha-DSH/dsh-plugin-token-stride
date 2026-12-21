# 标准化发版规范（SOP）

> [!CAUTION]
> **严禁在未经 Issue 溯源、质量门禁、文档同步和 CNB 流水线验证的情况下执行本地 `npm publish` 或随意打标签发布。**  
> 本仓库的所有正式版本必须严格遵循以下 **6 步标准流程**。

---

## 强制 6 步发版流程

```mermaid
flowchart LR
  S1["1. Issue 溯源"] --> S2["2. 最小变更 + 测试 + 基准"]
  S2 --> S3["3. 文档 & CHANGELOG 同步"]
  S3 --> S4["4. 审查与全量门禁"]
  S4 --> S5["5. 版本对齐 & Tag 触发 CNB"]
  S5 --> S6["6. 双端核验 & 回填清理"]
```

### 第 1 步：Issue 溯源
- 在 CNB 任务集（`he.zaocha/Harness-Agent/token-stride/-/issues`）中创建或确认对应 Issue，明确目标范围、优先级（`P0`/`P1`/`P2`）与验收标准。
- 无对应 Issue 的功能或修复变更不得进入发版标签。

### 第 2 步：Ponytail 最小变更 + 测试 + 基准
- 只做解决当前 Issue 所需的最小改动，不夹带无关重构。
- 新增/修复逻辑必须配套单元测试或集成测试（Rust `cargo test` / Vitest）。
- 如涉及压缩、去重、路由或索引性能路径，运行 `pnpm bench` 并确认总体字节节省率 `>= 60%`。

### 第 3 步：文档与 `CHANGELOG.md` 同步
- 根据实际代码变化同步更新受影响的文档：
  - 新增/变更工具 -> 更新 [docs/tools.md](./tools.md)、[README.md](../README.md)、[README.en.md](../README.en.md)
  - 新增/变更配置项 -> 更新 [docs/guide.md](./guide.md)、[README.md](../README.md)、[README.en.md](../README.en.md)
  - 变更安全边界、资源上限或架构 -> 更新 [docs/architecture-and-security.md](./architecture-and-security.md)
- 在 [CHANGELOG.md](../CHANGELOG.md) 顶部新增目标版本小节 `## [X.Y.Z] - YYYY-MM-DD`，按 `Added / Changed / Fixed / Security` 列出改动与 CNB Issue 编号。

### 第 4 步：代码审查、安全审计与本地全量门禁
在提交并打 tag 前，必须依次执行以下全部检查且全部退出码为 `0`（0 warning）：

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
pnpm build:ts
pnpm typecheck
pnpm lint
pnpm docs:check
pnpm audit:security
pnpm test
pnpm bench
pnpm release:check
pnpm test:dsh-e2e
```

其中：
- `pnpm docs:check`（[scripts/docs-check.mjs](../scripts/docs-check.mjs)）强制校验：7 个核心文档齐备非空、`CHANGELOG.md` 包含当前 `package.json` 版本小节、全部相对 Markdown 链接有效、8 个 `stride_*` 工具均已在文档收录、7 项配置键均已在文档收录。
- `pnpm release:check` 强制校验：`engines.dsh`、`package.json` 全球发布字段、`publishConfig.access === "public"`、无硬编码私有 `registry`、无源码/构建目录泄漏、`README.md` / `LICENSE` / 当前平台 `.node` 齐全。
- `pnpm test:dsh-e2e` 使用隔离临时 `DSH_HOME` 启动真实 `dsh` CLI 验证插件可正常解析与加载。

> [!TIP]
> 若修改了 Rust 文件中的 `format!` 调用，请特别确认参数已内联（避免 Linux CI 使用 Rust 1.88 Clippy 时触发 `clippy::uninlined-format-args`）。

### 第 5 步：版本对齐并推送语义化标签（触发 CNB 流水线）
严格遵守 SemVer，并确保以下 **4 处版本号完全一致**：
1. `package.json` 的 `version`
2. `Cargo.toml` 的 `[workspace.package].version` 与 `[workspace.dependencies].stride-core.version`（运行一次 `cargo test --workspace` 更新 `Cargo.lock` 以满足 CI `--locked`）
3. `CHANGELOG.md` 顶部的 `## [X.Y.Z]` 标题
4. Git 标签 `vX.Y.Z`

提交并推送后，CNB [.cnb.yml](../.cnb.yml) 自动执行：
- **`push` / `pull_request`**：在 `node:24-bookworm`（Rust `1.88.0` + pnpm `12.5.1`）运行完整质量门禁（含 `pnpm docs:check`）。
- **`tag_push` (`v*`)**：
  1. 校验 tag 与 `package.json` 版本一致；
  2. 交叉编译并打包 `linux-x64`、`win32-x64`（`cargo-xwin`）、`linux-arm64` 三个平台的原生动态库，重跑全部 Rust / TS / 文档 / 基准 / 多平台打包门禁（`--require-multi-native --npm-global`）；
  3. 使用 `CNB_TOKEN` 发布到镜像制品库；
  4. 通过 CI 秘钥配置注入的 `NPM_TOKEN` 发布到全球 **`https://registry.npmjs.org/`**（临时 `mktemp` `.npmrc`，退出自动销毁）。

### 第 6 步：双端核验、Issue 回填与宿主机清理
1. 确认 CNB `push` 与 `tag_push` 流水线全部为 `SUCCESS`。
2. 核验双仓库版本可用（注：npmjs.org CDN 同步可能需要数分钟）：
   ```sh
   npm view dsh-token-stride version dist-tags --registry=https://registry.npmjs.org/
   ```
3. 在对应 CNB Issue 下回填：提交 SHA、tag、CNB 流水线构建 ID、双端发布结果与验证命令输出，随后关闭 Issue。
4. 清理临时目录（如 `target/stride-batch-test-*`、临时 E2E 目录），确认工作区 `git status` 干净、无残留 `cargo` / `rustc` / `vitest` / `dsh` 进程。

---

## 发布前检查清单

- [ ] 已有对应 CNB Issue（编号可追溯）
- [ ] `package.json`、`Cargo.toml`、`Cargo.lock`、`CHANGELOG.md`、Git tag 版本四者一致
- [ ] `pnpm docs:check`、`pnpm audit:security` 与 `pnpm release:check` 均通过（公开文档无私有地址/秘钥路径，`README.md`/`README.en.md` 无失效相对链接，`docs/` 未打入 npm 包，依赖零高危漏洞）
- [ ] `cargo fmt` / `clippy -D warnings` / `cargo test` / `typecheck` / `lint` / `vitest` / `bench` / `test:dsh-e2e` 均通过
- [ ] 代码与配置文件中未出现任何明文 Token / 秘钥
- [ ] CNB `tag_push` 流水线已完成 CNB npm 与全球 npmjs.org 双端发布
- [ ] 已回填并关闭对应 Issue，已清理宿主机残留文件与进程

## 回滚与紧急修复原则

- npmjs.org 不建议随意 `unpublish` 已发布版本；若发现线上缺陷，应立即发布新的补丁版本（如 `vX.Y.(Z+1)`）修复，或在必要时使用 `npm dist-tag add dsh-token-stride@<last-good> latest` 临时回退默认标签。
- 用户侧可通过 `dsh plugin --profile <name> add dsh-token-stride@<last-good>` 立即回退到上一个稳定版本。

返回 [中文首页](../README.md) · 查看 [变更日志](../CHANGELOG.md)
