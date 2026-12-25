# 工具参考（`stride_*`）

本文档列出 `dsh-token-stride` 注册的全部 **8 个工具**的完整参数、返回契约、错误码与使用示例，事实源为 [src/plugin.ts](../src/plugin.ts) 与 `crates/stride-core/src/`。

> [!NOTE]
> 所有磁盘型工具（`stride_outline`、`stride_read_symbol`、`stride_context_pack`、`stride_batch_read`、`stride_batch_edit`）均通过 N-API ABI v5 的 libuv `AsyncTask` 异步执行，不阻塞 Node.js 事件循环与 SSE 流式响应。

---

## 1. `stride_read_ref`

**注册条件**：始终注册。  
**用途**：分页或按关键词回读被 `enableCompaction` 压缩保存的溢出引用。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `refId` | `string` | 是 | - | 压缩提示返回的引用 ID，如 `ref:out-001` |
| `offsetLine` | `integer` | 否 | `1` | 起始行号（1-based） |
| `limitLines` | `integer` | 否 | `120` | 最大返回行数（内核约束 `1`–`500`） |
| `keyword` | `string` | 否 | - | 可选的大小写不敏感子串过滤 |

### 返回字段
`{ found: boolean, text: string, totalLines: number, returnedLines: number, nextOffset: number | null, complete: boolean }`

### 示例
```json
{
  "refId": "ref:out-001",
  "offsetLine": 1,
  "limitLines": 80,
  "keyword": "FAILED"
}
```

---

## 2. `stride_telemetry`

**注册条件**：始终注册。  
**用途**：获取当前会话的 Token 使用、缓存命中率、字节压缩量与 Top-5 工具统计。

### 参数
无（`{}`）。

### 返回字段
若尚无记录返回 `{ sessionId, message: "No metrics recorded yet." }`；否则返回 `SessionSummary`：
- `sessionId`, `llmSteps`, `inputTokens`, `cachedTokens`, `outputTokens`, `cacheHitRatio`, `totalLlmMs`
- `totalToolCalls`, `totalToolErrors`, `totalToolMs`
- `rawOutputBytes`, `compactedOutputBytes`, `bytesSaved`
- `topToolsByBytes`: 最多 5 项 `{ tool, calls, errors, totalMs, rawBytes, compactedBytes }`
- `topToolsByMs`: 最多 5 项，字段同上

---

## 3. `stride_dispatch`

**注册条件**：`enableZeroTurnRouting = true`。  
**用途**：在当前回合直接调用长尾索引中被折叠隐藏的工具，避免额外的“发现 -> 调用”往返。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `name` | `string` | 是 | - | 长尾索引中的精确工具名（禁止递归调用 `stride_dispatch`） |
| `args` | `object` | 否 | `{}` | 透传给目标工具的参数对象 |

### 安全约束
允许调用**当前会话 `hiddenTools` 或已解锁 `unlocked` 白名单内**的工具（同一回合批量并发或重复调用同一工具均可幂等成功）；首次命中后会自动将其从 `hiddenTools` 迁入 `unlocked`，后续回合亦可直接调用。

### 错误码
| 错误前缀 | 含义 |
| :--- | :--- |
| `INVALID_TARGET` | 工具名为空或试图递归调用 `stride_dispatch` |
| `DISPATCH_DENIED` | 目标工具不在当前会话的隐藏长尾索引或已解锁列表内 |
| `TOOL_UNAVAILABLE_IN_SCOPE` | 目标工具当前作用域不可用（请勿重复重试，改用已注册核心工具） |

目标工具执行抛错时返回 `{ ok: false, tool, error, parameters }`，便于模型立即修正参数重试。

---

## 4. `stride_outline`

**注册条件**：`enableCodeTools = true`。  
**用途**：提取多文件结构大纲（语言、总行数、内容 hash `revision`、前 20 条 imports、符号签名与起止行号）。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `paths` | `string[]` | 是 | - | 最多 **20** 个工作区相对路径 |

### 渲染与返回
底层返回 `{ items: Array<{ ok, path?, error?, outline? }> }`；文本渲染器输出紧凑格式：
```text
=== src/plugin.ts (typescript, 664L, rev=a1b2c3d4) ===
L46-56 function function tryReplaceTextContent(...)
```

---

## 5. `stride_read_symbol`

**注册条件**：`enableCodeTools = true`。  
**用途**：按符号名精确读取函数、类、结构体、Trait 或 `impl<T>` 代码块及行号。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `path` | `string` | 是 | - | 工作区相对路径 |
| `symbols` | `string[]` | 是 | - | 要提取的符号名列表 |

### 返回字段
`{ path: string, revision: string, found: SymbolBody[], missing: string[] }`  
其中每个 `SymbolBody` 为 `{ name, kind, startLine, endLine, code }`。

---

## 6. `stride_context_pack`

**注册条件**：`enableCodeTools = true`。  
**用途**：单回合侦察：全文检索关键词、按命中次数排序最多 Top-6 文件，在 Token 预算内返回文件大纲与命中符号片段（每个片段最多 40 行）。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `query` | `string` | 是 | - | 检索关键词或标识符 |
| `subPath` | `string` | 否 | - | 可选的相对目录前缀 |
| `maxTokens` | `integer` | 否 | `2000` | 预算上限（内核 clamp 至 `256`–`16384`，按 `maxTokens * 4` 字节估算） |

### 返回字段
`{ query, totalHits, files: Array<{ path, revision, matchLines, outline, snippets }>, estimatedTokens, truncated }`

---

## 7. `stride_batch_read`

**注册条件**：`enableCodeTools = true`。  
**用途**：单回合批量读取最多 **32** 个文件（支持按符号或行范围读取），附带字节预算截断与文件不存在时的近似路径恢复建议。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `items` | `BatchReadRequest[]` | 是 | - | 每项 `{ path, symbols?, offsetLine?, limitLines? }`（`limitLines` 默认 `120`，clamp 至 `1`–`500`） |
| `maxTotalBytes` | `integer` | 否 | `65536` | 组合字节预算（内核 clamp 至 `1024`–`262144`） |

### 返回字段
`{ items: Array<{ path, ok, revision, content, error, suggestions }>, totalBytes, truncated }`  
当某个文件返回 `NOT_FOUND` 时，`suggestions` 会给出最多 3 个 Levenshtein 近似路径。

### 示例
```json
{
  "items": [
    { "path": "src/config.ts", "offsetLine": 1, "limitLines": 40 },
    { "path": "src/plugin.ts", "symbols": ["tryReplaceTextContent"] }
  ],
  "maxTotalBytes": 32768
}
```

---

## 8. `stride_batch_edit`

**注册条件**：`enableCodeTools = true`。  
**用途**：跨文件精确替换编辑器。**两阶段执行**：
1. **全量预检（Preflight）**：在内存中验证权限、路径安全、`expectedRevision` CAS、以及每条 `oldText` 的**唯一匹配**。任一检查失败时 **0 字节写入**。
2. **原子临时文件提交**：每个文件写入同目录 PID 隔离临时文件并在 `fs::rename` 前再次检查目标是否变为 symlink；提交完成后失效工作区索引缓存。

### 参数
| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `edits` | `BatchEditOp[]` | 是 | - | `1`–`64` 条 `{ path, oldText, newText, expectedRevision? }` |

### 返回字段与 `effectState` 语义
```json
{
  "ok": true,
  "effectState": "committed",
  "appliedFiles": 1,
  "receipts": [
    {
      "path": "src/example.ts",
      "revisionBefore": "1122aabb",
      "revisionAfter": "3344ccdd",
      "bytesDelta": 12
    }
  ],
  "errorCode": null,
  "errorMessage": null,
  "retryable": false,
  "recoveryHint": null,
  "suggestions": []
}
```

| `effectState` | 含义 | 处理建议 |
| :--- | :--- | :--- |
| `"none"` | 预检失败或首个文件提交前失败，**未修改任何文件** | 按 `errorCode` / `recoveryHint` / `suggestions` 修正后重试 |
| `"partial"` | 多文件提交阶段中途失败（如磁盘/重命名错误或提交前变为 symlink） | **务必检查 `receipts`**：列表中文件已落盘生效，切勿盲目整批重试 |
| `"committed"` | 全部文件已原子提交成功 | 完成 |

### 常见错误码
| `errorCode` | 触发场景 | `retryable` |
| :--- | :--- | :---: |
| `POLICY_DENIED` | 只读沙箱策略拒绝写入，或提交前目标路径变为 symlink | `false` |
| `INVALID_ARGUMENT` | `edits` 为空、超过 64 条或某条 `oldText` 为空 | `false` |
| `PATH_ERROR` | 路径逃逸、symlink 拦截、凭证文件（`CREDENTIAL_DENIED`）或 `NOT_FOUND` | 仅在有 `suggestions` 时为 `true` |
| `REVISION_CONFLICT` | 文件实际 hash 与 `expectedRevision` 不一致 | `true`（附带当前 revision） |
| `MATCH_NOT_FOUND` | `oldText` 未找到 | `true`（附带最接近行片段 `recoveryHint`） |
| `AMBIGUOUS_MATCH` | `oldText` 命中超过 1 处 | `true`（需补充上下文） |
| `WRITE_FAILED` / `RENAME_FAILED` / `IO_ERROR` | 磁盘读写或重命名系统错误 | `false` |

> [!TIP]
> 建议先通过 `stride_outline` / `stride_batch_read` 获取 `revision`，并在 `stride_batch_edit` 中传入 `expectedRevision`，以实现并发安全的乐观锁编辑。

---

## 常见路径级错误前缀（读/搜/大纲/批量工具通用）

- `POLICY_DENIED`：包含 `..`、逃逸工作区根目录、或任一祖先/叶子路径为 symlink。
- `CREDENTIAL_DENIED`：命中凭证防火墙黑名单。
- `NOT_FOUND`：目标文件不存在。
- `INVALID_PATH` / `INVALID_WORKSPACE`：路径为空/含 `\0` 或工作区根目录不可访问。
- `IO_ERROR`：目录当文件读取或超过 `2 MiB` 单文件读取上限等文件系统错误。

返回 [中文首页](../README.md) · 查看 [使用与配置指南](./guide.md) · 查看 [架构与安全说明](./architecture-and-security.md)
