import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

export interface RawStrideRuntime {
  abiVersion(): number
  recordLlmStep(sessionId: string, inputTokens: number, cachedTokens: number, outputTokens: number, durationMs: number): void
  recordToolCall(sessionId: string, toolName: string, durationMs: number, rawBytes: number, compactedBytes: number, isError: boolean): void
  telemetrySnapshotJson(sessionId: string): string | null
  compactShellJson(sessionId: string, raw: string, maxBytes: number): string
  compactJsonPayload(sessionId: string, raw: string, maxBytes: number): string
  readRefJson(sessionId: string, refId: string, offsetLine: number, limitLines: number, keyword?: string): string
  dedupReadJson(sessionId: string, key: string, callId: string, content: string, liveCallIds: string[]): string
  disposeSession(sessionId: string): void
  dispose(): void
}

function clampU32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(0xffffffff, Math.trunc(value))
}

export class StrideRuntimeClient {
  private readonly raw: RawStrideRuntime

  constructor(raw: RawStrideRuntime) {
    this.raw = raw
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
    return JSON.parse(this.raw.compactShellJson(sessionId, raw, maxBytes)) as CompactResult
  }

  compactJson(sessionId: string, raw: string, maxBytes: number): CompactResult {
    return JSON.parse(this.raw.compactJsonPayload(sessionId, raw, maxBytes)) as CompactResult
  }

  readRef(sessionId: string, refId: string, offsetLine = 1, limitLines = 120, keyword?: string): RefReadResult {
    return JSON.parse(this.raw.readRefJson(sessionId, refId, offsetLine, limitLines, keyword)) as RefReadResult
  }

  dedupRead(sessionId: string, key: string, callId: string, content: string, liveCallIds: string[]): DedupDecision {
    return JSON.parse(this.raw.dedupReadJson(sessionId, key, callId, content, liveCallIds)) as DedupDecision
  }

  disposeSession(sessionId: string): void {
    this.raw.disposeSession(sessionId)
  }

  dispose(): void {
    this.raw.dispose()
  }
}

export function loadStrideRuntime(addonPath?: string): StrideRuntimeClient {
  const require = createRequire(import.meta.url)
  const root = fileURLToPath(new URL('..', import.meta.url))
  const resolved = addonPath ?? join(root, 'native', `${process.platform}-${process.arch}`, 'stride_core.node')
  const mod = require(resolved) as { StrideRuntime: new () => RawStrideRuntime }
  return new StrideRuntimeClient(new mod.StrideRuntime())
}
