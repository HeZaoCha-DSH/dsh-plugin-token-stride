import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JsFallbackStrideRuntime } from './fallback-runtime.js'

export type RuntimeBackend = 'native' | 'js-fallback'

export interface RuntimeInfo {
  backend: RuntimeBackend
  platform: string
  abiVersion: number
  addonPath: string
  fallbackReason?: string
}

export interface LoadStrideOptions {
  addonPath?: string
  requireNative?: boolean
}

export interface ToolRankEntry {
  tool: string
  calls: number
  errors: number
  totalMs: number
  rawBytes: number
  compactedBytes: number
}

export interface SessionSummary {
  sessionId: string
  llmSteps: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  cacheHitRatio: number
  totalLlmMs: number
  totalToolCalls: number
  totalToolErrors: number
  totalToolMs: number
  rawOutputBytes: number
  compactedOutputBytes: number
  bytesSaved: number
  topToolsByBytes: ToolRankEntry[]
  topToolsByMs: ToolRankEntry[]
}

export interface CompactResult {
  compacted: boolean
  kind: string
  text: string
  rawBytes: number
  compactedBytes: number
  refId: string | null
}

export interface RefReadResult {
  found: boolean
  text: string
  totalLines: number
  returnedLines: number
  nextOffset: number | null
  complete: boolean
}

export interface DedupDecision {
  kind: 'full' | 'unchanged' | 'diff'
  text: string
  refCallId: string | null
  rawBytes: number
  outputBytes: number
  bytesSaved: number
}

export interface ToolDescriptor {
  name: string
  description: string
}

export interface RoutePlan {
  intents: string[]
  allowTools: string[]
  hiddenTools: string[]
  compactIndex: string
}

export interface IndexedFile {
  relPath: string
  bytes: number
  modifiedMs: number
}

export interface SymbolEntry {
  kind: string
  name: string
  signature: string
  startLine: number
  endLine: number
}

export interface FileOutline {
  path: string
  language: string
  lineCount: number
  revision: string
  imports: string[]
  symbols: SymbolEntry[]
}

export interface SymbolBody {
  name: string
  kind: string
  startLine: number
  endLine: number
  code: string
}

export interface SymbolReadResult {
  path: string
  revision: string
  found: SymbolBody[]
  missing: string[]
}

export interface ContextPackResult {
  query: string
  totalHits: number
  files: {
    path: string
    revision: string
    matchLines: number[]
    outline: string[]
    snippets: SymbolBody[]
  }[]
  estimatedTokens: number
  truncated: boolean
}

export interface BatchReadRequest {
  path: string
  symbols?: string[]
  offsetLine?: number
  limitLines?: number
}

export interface BatchReadResponse {
  items: {
    path: string
    ok: boolean
    revision: string | null
    content: string | null
    error: string | null
    suggestions: string[]
  }[]
  totalBytes: number
  truncated: boolean
}

export interface BatchEditOp {
  path: string
  oldText: string
  newText: string
  expectedRevision?: string
}

export interface BatchEditResponse {
  ok: boolean
  effectState: 'none' | 'partial' | 'committed'
  appliedFiles: number
  receipts: {
    path: string
    revisionBefore: string
    revisionAfter: string
    bytesDelta: number
  }[]
  errorCode: string | null
  errorMessage: string | null
  retryable: boolean
  recoveryHint: string | null
  suggestions: string[]
}

export interface RawStrideRuntime {
  abiVersion(): number
  recordLlmStep(sessionId: string, inputTokens: number, cachedTokens: number, outputTokens: number, durationMs: number): void
  recordToolCall(sessionId: string, toolName: string, durationMs: number, rawBytes: number, compactedBytes: number, isError: boolean): void
  telemetrySnapshotJson(sessionId: string): string | null
  compactShellJson(sessionId: string, raw: string, maxBytes: number): string
  compactJsonPayload(sessionId: string, raw: string, maxBytes: number): string
  readRefJson(sessionId: string, refId: string, offsetLine: number, limitLines: number, keyword?: string): string
  dedupReadJson(sessionId: string, key: string, callId: string, content: string, liveCallIds: string[]): string
  routeToolsJson(userMessage: string, availableToolsJson: string, alreadyUnlocked: string[]): string
  scanWorkspaceJson(workspaceRoot: string, forceRefresh: boolean): Promise<string>
  invalidateWorkspaceCache(workspaceRoot: string): void
  outlineFilesJson(workspaceRoot: string, paths: string[]): Promise<string>
  readSymbolsJson(workspaceRoot: string, path: string, symbols: string[]): Promise<string>
  contextPackJson(workspaceRoot: string, query: string, subPath: string | null | undefined, maxTokens: number): Promise<string>
  batchReadJson(workspaceRoot: string, requestsJson: string, maxTotalBytes: number): Promise<string>
  batchEditJson(workspaceRoot: string, readOnly: boolean, editsJson: string): Promise<string>
  disposeSession(sessionId: string): void
  dispose(): void
}

function clampU32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(0xffffffff, Math.trunc(value))
}

export class StrideRuntimeClient {
  private readonly raw: RawStrideRuntime
  private readonly info: RuntimeInfo

  constructor(raw: RawStrideRuntime, info?: RuntimeInfo) {
    this.raw = raw
    this.info = info ?? {
      backend: 'native',
      platform: `${process.platform}-${process.arch}`,
      abiVersion: raw.abiVersion(),
      addonPath: '',
    }
  }

  runtimeInfo(): RuntimeInfo {
    return { ...this.info }
  }

  abiVersion(): number {
    return this.raw.abiVersion()
  }

  recordLlmStep(sessionId: string, inputTokens: number, cachedTokens: number, outputTokens: number, durationMs: number): void {
    this.raw.recordLlmStep(
      sessionId,
      clampU32(inputTokens),
      clampU32(cachedTokens),
      clampU32(outputTokens),
      clampU32(durationMs),
    )
  }

  recordToolCall(sessionId: string, toolName: string, durationMs: number, rawBytes: number, compactedBytes: number, isError: boolean): void {
    this.raw.recordToolCall(
      sessionId,
      toolName,
      clampU32(durationMs),
      clampU32(rawBytes),
      clampU32(compactedBytes),
      isError,
    )
  }

  telemetrySnapshot(sessionId: string): SessionSummary | null {
    const raw = this.raw.telemetrySnapshotJson(sessionId)
    return raw === null ? null : (JSON.parse(raw) as SessionSummary)
  }

  compactShell(sessionId: string, raw: string, maxBytes: number): CompactResult {
    return JSON.parse(this.raw.compactShellJson(sessionId, raw, clampU32(maxBytes))) as CompactResult
  }

  compactJson(sessionId: string, raw: string, maxBytes: number): CompactResult {
    return JSON.parse(this.raw.compactJsonPayload(sessionId, raw, clampU32(maxBytes))) as CompactResult
  }

  readRef(sessionId: string, refId: string, offsetLine = 1, limitLines = 120, keyword?: string): RefReadResult {
    return JSON.parse(this.raw.readRefJson(sessionId, refId, clampU32(offsetLine), clampU32(limitLines), keyword)) as RefReadResult
  }

  dedupRead(sessionId: string, key: string, callId: string, content: string, liveCallIds: string[]): DedupDecision {
    return JSON.parse(this.raw.dedupReadJson(sessionId, key, callId, content, liveCallIds)) as DedupDecision
  }

  routeTools(userMessage: string, available: ToolDescriptor[], alreadyUnlocked: string[]): RoutePlan {
    return JSON.parse(this.raw.routeToolsJson(userMessage, JSON.stringify(available), alreadyUnlocked)) as RoutePlan
  }

  async scanWorkspace(workspaceRoot: string, forceRefresh = false): Promise<IndexedFile[]> {
    return JSON.parse(await this.raw.scanWorkspaceJson(workspaceRoot, forceRefresh)) as IndexedFile[]
  }

  invalidateWorkspaceCache(workspaceRoot: string): void {
    this.raw.invalidateWorkspaceCache(workspaceRoot)
  }

  async outlineFiles(workspaceRoot: string, paths: string[]): Promise<{ ok: boolean; outline?: FileOutline; path?: string; error?: string }[]> {
    return JSON.parse(await this.raw.outlineFilesJson(workspaceRoot, paths)) as { ok: boolean; outline?: FileOutline; path?: string; error?: string }[]
  }

  async readSymbols(workspaceRoot: string, path: string, symbols: string[]): Promise<SymbolReadResult> {
    return JSON.parse(await this.raw.readSymbolsJson(workspaceRoot, path, symbols)) as SymbolReadResult
  }

  async contextPack(workspaceRoot: string, query: string, subPath?: string, maxTokens = 2000): Promise<ContextPackResult> {
    return JSON.parse(await this.raw.contextPackJson(workspaceRoot, query, subPath ?? null, clampU32(maxTokens))) as ContextPackResult
  }

  async batchRead(workspaceRoot: string, requests: BatchReadRequest[], maxTotalBytes = 65536): Promise<BatchReadResponse> {
    return JSON.parse(await this.raw.batchReadJson(workspaceRoot, JSON.stringify(requests), clampU32(maxTotalBytes))) as BatchReadResponse
  }

  async batchEdit(workspaceRoot: string, readOnly: boolean, edits: BatchEditOp[]): Promise<BatchEditResponse> {
    return JSON.parse(await this.raw.batchEditJson(workspaceRoot, readOnly, JSON.stringify(edits))) as BatchEditResponse
  }

  disposeSession(sessionId: string): void {
    this.raw.disposeSession(sessionId)
  }

  dispose(): void {
    this.raw.dispose()
  }
}

export function loadStrideRuntime(optionsOrPath?: string | LoadStrideOptions): StrideRuntimeClient {
  const opts: LoadStrideOptions =
    typeof optionsOrPath === 'string' ? { addonPath: optionsOrPath } : (optionsOrPath ?? {})
  const require = createRequire(import.meta.url)
  const root = fileURLToPath(new URL('..', import.meta.url))
  const platform = `${process.platform}-${process.arch}`
  const resolved = opts.addonPath ?? join(root, 'native', platform, 'stride_core.node')
  try {
    const mod = require(resolved) as { StrideRuntime: new () => RawStrideRuntime }
    const raw = new mod.StrideRuntime()
    return new StrideRuntimeClient(raw, {
      backend: 'native',
      platform,
      abiVersion: raw.abiVersion(),
      addonPath: resolved,
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    if (opts.requireNative) {
      throw new Error(
        `dsh-token-stride: failed to load native addon for ${platform} at "${resolved}" (${detail}). Run "pnpm build:native" to build it for this platform.`,
      )
    }
    const fallback = new JsFallbackStrideRuntime()
    return new StrideRuntimeClient(fallback, {
      backend: 'js-fallback',
      platform,
      abiVersion: fallback.abiVersion(),
      addonPath: resolved,
      fallbackReason: detail,
    })
  }
}
