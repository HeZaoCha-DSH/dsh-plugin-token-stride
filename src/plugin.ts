import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { Config } from './config.js'
import { loadStrideRuntime, type StrideRuntimeClient } from './native.js'

export const name = 'token-stride'
export const inject = ['tools'] as const
export { Config }

const SHELL_TOOLS = new Set(['pwsh', 'bash', 'ops_bash', 'shell', 'run_command'])
const READ_TOOLS = new Set(['read', 'ops_inspect_local_file', 'ops_read_files', 'stride_read_symbol', 'stride_batch_read'])

export interface ApplyOptions {
  runtime?: StrideRuntimeClient
  addonPath?: string
}

function extractText(content: readonly { type?: string; text?: string }[] | undefined): string | null {
  if (!Array.isArray(content) || content.length === 0) return null
  const parts: string[] = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : null
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()
  return (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))
}

function buildReadKey(toolName: string, args: unknown): string {
  if (args && typeof args === 'object') {
    const rec = args as Record<string, unknown>
    const path = typeof rec.path === 'string' ? rec.path : typeof rec.file_path === 'string' ? rec.file_path : ''
    const offset = typeof rec.offset === 'number' ? rec.offset : 1
    const limit = typeof rec.limit === 'number' ? rec.limit : 0
    if (path.length > 0) return `${path}:${offset}:${limit}`
  }
  return `${toolName}:${JSON.stringify(args ?? {})}`
}

function collectLiveCallIds(options: GenerateOptions): string[] {
  const ids: string[] = []
  const messages = (options as unknown as { messages?: readonly Record<string, unknown>[] }).messages
  if (!Array.isArray(messages)) return ids
  for (const msg of messages) {
    const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : typeof msg.callId === 'string' ? msg.callId : undefined
    if (callId) ids.push(callId)
  }
  return ids
}

export function applyWithRuntime(ctx: Context, config: Config, options: ApplyOptions = {}): StrideRuntimeClient {
  const rt = options.runtime ?? loadStrideRuntime(options.addonPath)
  const inflightStart = new Map<string, number>()
  const liveCallsBySession = new Map<string, string[]>()

  const toolsService = ctx.get('tools') as
    | { register?: (def: ToolDefinition) => () => void }
    | undefined

  const registerDisposers: (() => void)[] = []

  if (typeof toolsService?.register === 'function') {
    const readRefTool: ToolDefinition = {
      name: 'stride_read_ref',
      description: 'Read lines or filter by keyword from a compacted token-stride overflow reference (e.g. ref:out-001).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['refId'],
        properties: {
          refId: { type: 'string', description: 'Reference ID returned by token-stride compaction.' },
          offsetLine: { type: 'integer', default: 1, description: '1-based starting line number.' },
          limitLines: { type: 'integer', default: 120, description: 'Maximum lines to return (1-500).' },
          keyword: { type: 'string', description: 'Optional case-insensitive line filter.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            found: { type: 'boolean' },
            text: { type: 'string' },
            totalLines: { type: 'integer' },
            returnedLines: { type: 'integer' },
            nextOffset: { type: 'integer' },
            complete: { type: 'boolean' },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const sessionId = exec?.agent?.session?.id ?? 'default'
        const refId = typeof args.refId === 'string' ? args.refId : ''
        const offsetLine = typeof args.offsetLine === 'number' ? args.offsetLine : 1
        const limitLines = typeof args.limitLines === 'number' ? args.limitLines : 120
        const keyword = typeof args.keyword === 'string' ? args.keyword : undefined
        const res = rt.readRef(sessionId, refId, offsetLine, limitLines, keyword)
        return res as unknown as Record<string, unknown>
      },
    }
    registerDisposers.push(toolsService.register(readRefTool))

    const telemetryTool: ToolDefinition = {
      name: 'stride_telemetry',
      description: 'Return current session token efficiency, cache hit ratio, bytes saved, and tool latency stats.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute(_rawArgs: unknown, exec) {
        const sessionId = exec?.agent?.session?.id ?? 'default'
        const snap = rt.telemetrySnapshot(sessionId)
        return (snap ?? { sessionId, message: 'No metrics recorded yet.' }) as unknown as Record<string, unknown>
      },
    }
    registerDisposers.push(toolsService.register(telemetryTool))
  }

  const eventDisposers: (() => void)[] = []

  if (typeof ctx.on === 'function') {
    eventDisposers.push(
      ctx.on(
        'llm/stream',
        async function* (genOptions: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
          const startedAt = Date.now()
          const sessionId = (genOptions as { sessionId?: string }).sessionId
          if (sessionId) {
            liveCallsBySession.set(sessionId, collectLiveCallIds(genOptions))
          }
          let inputTokens = 0
          let cachedTokens = 0
          let outputTokens = 0
          for await (const chunk of next()) {
            const rawChunk = chunk as unknown as Record<string, unknown>
            const usage = rawChunk.usage as Record<string, unknown> | undefined
            if (usage) {
              if (typeof usage.inputTokens === 'number') inputTokens = usage.inputTokens
              else if (typeof usage.promptTokens === 'number') inputTokens = usage.promptTokens
              if (typeof usage.cachedTokens === 'number') cachedTokens = usage.cachedTokens
              else if (typeof usage.cacheReadInputTokens === 'number') cachedTokens = usage.cacheReadInputTokens
              if (typeof usage.outputTokens === 'number') outputTokens = usage.outputTokens
              else if (typeof usage.completionTokens === 'number') outputTokens = usage.completionTokens
            }
            yield chunk
          }
          if (config.enableTelemetry && sessionId) {
            rt.recordLlmStep(sessionId, inputTokens, cachedTokens, outputTokens, Date.now() - startedAt)
          }
        },
        { global: true },
      ),
    )

    eventDisposers.push(
      ctx.on(
        'tools/pre-execute',
        async (exec, next) => {
          if (exec?.callId) {
            if (inflightStart.size >= 256) {
              const oldest = inflightStart.keys().next().value
              if (oldest !== undefined) inflightStart.delete(oldest)
            }
            inflightStart.set(exec.callId, Date.now())
          }
          return next()
        },
        { global: true },
      ),
    )

    eventDisposers.push(
      ctx.on(
        'tools/result',
        (exec: Readonly<ToolExecution>, result: ToolExecutionResult) => {
          const sessionId = exec?.agent?.session?.id
          const callId = exec?.callId ?? ''
          const startedAt = callId ? inflightStart.get(callId) : undefined
          if (callId) inflightStart.delete(callId)
          const durationMs = startedAt !== undefined ? Date.now() - startedAt : 0
          if (!sessionId) return

          const text = extractText(result?.content as readonly { type?: string; text?: string }[] | undefined)
          if (text === null) {
            if (config.enableTelemetry) {
              rt.recordToolCall(sessionId, exec.name, durationMs, 0, 0, Boolean(result?.isError))
            }
            return
          }

          const rawBytes = Buffer.byteLength(text, 'utf8')
          let finalBytes = rawBytes

          if (config.enableReadDedup && !result.isError && READ_TOOLS.has(exec.name) && callId) {
            const key = buildReadKey(exec.name, (exec as unknown as { args?: unknown; input?: unknown }).args ?? (exec as unknown as { input?: unknown }).input)
            const liveIds = liveCallsBySession.get(sessionId) ?? []
            const decision = rt.dedupRead(sessionId, key, callId, text, liveIds)
            if (decision.kind !== 'full') {
              ;(result as { content: { type: 'text'; text: string }[] }).content = [{ type: 'text', text: decision.text }]
              finalBytes = Buffer.byteLength(decision.text, 'utf8')
            }
          } else if (config.enableCompaction && exec.name !== 'stride_read_ref' && exec.name !== 'stride_telemetry') {
            if (SHELL_TOOLS.has(exec.name)) {
              const compacted = rt.compactShell(sessionId, text, config.shellMaxBytes)
              if (compacted.compacted) {
                ;(result as { content: { type: 'text'; text: string }[] }).content = [{ type: 'text', text: compacted.text }]
                finalBytes = Buffer.byteLength(compacted.text, 'utf8')
              }
            } else if (rawBytes > config.jsonMaxBytes && looksLikeJson(text)) {
              const compacted = rt.compactJson(sessionId, text, config.jsonMaxBytes)
              if (compacted.compacted) {
                ;(result as { content: { type: 'text'; text: string }[] }).content = [{ type: 'text', text: compacted.text }]
                finalBytes = Buffer.byteLength(compacted.text, 'utf8')
              }
            }
          }

          if (config.enableTelemetry) {
            rt.recordToolCall(sessionId, exec.name, durationMs, rawBytes, finalBytes, Boolean(result?.isError))
          }
        },
        { global: true },
      ),
    )

    const cleanupSession = (sessionId: string | undefined) => {
      if (!sessionId) return
      liveCallsBySession.delete(sessionId)
      rt.disposeSession(sessionId)
    }

    eventDisposers.push(
      ctx.on('agent/disposed', ({ agent }: { agent?: { session?: { id?: string } } }) => {
        cleanupSession(agent?.session?.id)
      }, { global: true }),
    )
    eventDisposers.push(
      ctx.on('session/disposed', (session: { id?: string }) => {
        cleanupSession(session?.id)
      }, { global: true }),
    )
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of registerDisposers.splice(0)) dispose()
      for (const dispose of eventDisposers.splice(0)) dispose()
      inflightStart.clear()
      liveCallsBySession.clear()
      rt.dispose()
    }, 'token-stride: release tools, hooks, and native runtime')
  }

  return rt
}

export function apply(ctx: Context, config: Config): void {
  applyWithRuntime(ctx, config)
}
