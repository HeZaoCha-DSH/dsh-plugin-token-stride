import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Config } from './config.js'
import {
  loadStrideRuntime,
  type BatchEditOp,
  type BatchReadRequest,
  type StrideRuntimeClient,
  type ToolDescriptor,
} from './native.js'

export const name = 'token-stride'
export const inject = ['tools'] as const
export { Config }

const SHELL_TOOLS = new Set(['pwsh', 'bash', 'ops_bash', 'shell', 'run_command'])
const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'ops_write_file',
  'ops_edit_file',
  'ops_replace',
  'ops_copy',
  'ops_move',
  'ops_remove',
  'stride_batch_edit',
])
const READ_TOOLS = new Set(['read', 'ops_inspect_local_file', 'ops_read_files', 'stride_read_symbol', 'stride_batch_read'])
const MAX_SESSIONS = 256
const FULL_POWER_SYMBOL = Symbol.for('dsh.harness.fullPowerSessions')
const FULL_POWER_COMPACT_MIN_BYTES = 32768

export interface ApplyOptions {
  runtime?: StrideRuntimeClient
  addonPath?: string
  workspaceRootFallback?: string
}

interface SessionRouteState {
  unlocked: Set<string>
  hiddenTools: Set<string>
  agentScopedTools: Set<string>
  compactIndex: string
  lastPrompt: string
  isSubagent: boolean
  restriction?: (() => void) | undefined
}

type AgentLike = {
  session?: { id?: string; header?: { origin?: string; delegationDepth?: number } }
  ctx?: { get?: (k: string) => unknown }
}

function isFullPowerSession(sessionId: string | undefined): boolean {
  if (!sessionId) return false
  const store = (globalThis as Record<symbol, unknown>)[FULL_POWER_SYMBOL]
  if (!(store instanceof Map)) return false
  const entry = store.get(sessionId) as { enabled?: boolean } | undefined
  return Boolean(entry?.enabled)
}

function isSubagentScope(agent: AgentLike | undefined): boolean {
  const hdr = agent?.session?.header
  return hdr?.origin === 'subagent' || (typeof hdr?.delegationDepth === 'number' && hdr.delegationDepth > 0)
}

function ensureRouteState(
  routesBySession: Map<string, SessionRouteState>,
  sessionId: string,
  subagent: boolean,
  initialPrompt: string,
): SessionRouteState {
  const existing = routesBySession.get(sessionId)
  if (existing) {
    // Refresh LRU order while preserving subagent status if already known.
    routesBySession.delete(sessionId)
    routesBySession.set(sessionId, existing)
    if (subagent) existing.isSubagent = true
    return existing
  }
  while (routesBySession.size >= MAX_SESSIONS) {
    let evictKey: string | undefined
    for (const [k, v] of routesBySession) {
      if (v.isSubagent) {
        evictKey = k
        break
      }
    }
    if (evictKey === undefined) {
      evictKey = routesBySession.keys().next().value
    }
    if (evictKey === undefined) break
    routesBySession.get(evictKey)?.restriction?.()
    routesBySession.delete(evictKey)
  }
  const created: SessionRouteState = {
    unlocked: new Set<string>(),
    hiddenTools: new Set<string>(),
    agentScopedTools: new Set<string>(),
    compactIndex: '',
    lastPrompt: initialPrompt,
    isSubagent: subagent,
  }
  routesBySession.set(sessionId, created)
  return created
}

function tryReplaceTextContent(result: ToolExecutionResult, text: string): boolean {
  try {
    if (!result || Object.isFrozen(result)) return false
    const rec = result as { content?: unknown }
    if (Array.isArray(rec.content) && Object.isFrozen(rec.content)) return false
    rec.content = [{ type: 'text', text }]
    return true
  } catch {
    return false
  }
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

export function buildReadKey(toolName: string, args: unknown, platform: NodeJS.Platform = process.platform): string {
  if (args && typeof args === 'object') {
    const rec = args as Record<string, unknown>
    const raw =
      typeof rec.path === 'string'
        ? rec.path
        : typeof rec.file_path === 'string'
          ? rec.file_path
          : typeof rec.filePath === 'string'
            ? rec.filePath
            : typeof rec.target_file === 'string'
              ? rec.target_file
              : ''
    const offset = typeof rec.offset === 'number' ? rec.offset : 1
    const limit = typeof rec.limit === 'number' ? rec.limit : 0
    if (raw.length > 0) {
      const normalized = raw.replaceAll('\\', '/')
      const path = platform === 'win32' ? normalized.toLowerCase() : normalized
      return `${path}:${offset}:${limit}`
    }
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

interface ResolvedSandboxPolicy {
  workspaceRoot: string
  additionalRoots: string[]
  dangerFullAccess: boolean
  readOnly: boolean
}

function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(rootPath).toLowerCase() : resolve(rootPath)
  const normCandidate = process.platform === 'win32' ? resolve(candidatePath).toLowerCase() : resolve(candidatePath)
  const rel = relative(normRoot, normCandidate)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}

function isSafeDynamicRoot(dirPath: string): boolean {
  const normalized = resolve(dirPath)
  if (dirname(normalized) === normalized) return false
  const stripped = normalized.replace(/^[A-Za-z]:[\\/]+/, '').replace(/^\/+/, '')
  const segments = stripped.split(/[\\/]+/).filter(Boolean)
  if (segments.length < 2) return false
  const firstSeg = segments[0]!.toLowerCase()
  if ((firstSeg === 'users' || firstSeg === 'home') && segments.length <= 2) return false
  return true
}

function findCommonExistingDir(absPaths: readonly string[]): string | null {
  if (absPaths.length === 0) return null
  const resolved = absPaths.map((p) => resolve(p))
  let cur = dirname(resolved[0]!)
  try {
    if (existsSync(resolved[0]!) && statSync(resolved[0]!).isDirectory()) cur = resolved[0]!
  } catch {
    // Missing leaf file falls back to parent directory lookup below.
  }
  while (true) {
    let dirExists = false
    try {
      dirExists = existsSync(cur) && statSync(cur).isDirectory()
    } catch {
      dirExists = false
    }
    if (dirExists && resolved.every((p) => isPathWithinRoot(cur, p))) break
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
  return isSafeDynamicRoot(cur) ? cur : null
}

function resolveWorkspacePolicy(
  ctx: Context,
  exec: ToolRunContext | undefined,
  fallback?: string,
): ResolvedSandboxPolicy {
  try {
    const policySvc = ctx.get('sandboxPolicy') as
      | {
          resolve?: (input: { session: unknown }) => {
            workspaceRoot?: string
            mode?: string
            additionalWritableRoots?: readonly string[]
          }
        }
      | undefined
    const session = exec?.agent?.session
    if (policySvc?.resolve && session) {
      const resolved = policySvc.resolve({ session })
      const root =
        typeof resolved?.workspaceRoot === 'string' && resolved.workspaceRoot.length > 0
          ? resolved.workspaceRoot
          : (fallback ?? process.cwd())
      const additionalRoots = Array.isArray(resolved?.additionalWritableRoots)
        ? resolved.additionalWritableRoots.filter(
            (r): r is string => typeof r === 'string' && isAbsolute(r) && !r.includes('\0'),
          )
        : []
      const dangerFullAccess = resolved?.mode === 'danger-full-access'
      const writable = resolved?.mode === 'workspace-write' || dangerFullAccess
      return { workspaceRoot: root, additionalRoots, dangerFullAccess, readOnly: !writable }
    }
  } catch {
    // Fail closed when sandboxPolicy throws or is unavailable.
  }
  return { workspaceRoot: fallback ?? process.cwd(), additionalRoots: [], dangerFullAccess: false, readOnly: true }
}

function selectEffectiveRoot(policy: ResolvedSandboxPolicy, rawPaths: readonly string[]): string {
  const paths = rawPaths.filter((p) => typeof p === 'string' && p.length > 0 && !p.includes('\0'))
  if (paths.length === 0 || paths.some((p) => !isAbsolute(p))) return policy.workspaceRoot
  if (paths.every((p) => isPathWithinRoot(policy.workspaceRoot, p))) return policy.workspaceRoot
  for (const extra of policy.additionalRoots) {
    if (paths.every((p) => isPathWithinRoot(extra, p))) return extra
  }
  if (policy.dangerFullAccess) {
    const common = findCommonExistingDir(paths)
    if (common !== null) return common
  }
  return policy.workspaceRoot
}

function resolveWorkspaceRoot(
  ctx: Context,
  exec: ToolRunContext | undefined,
  fallback?: string,
  targetPaths: readonly string[] = [],
): string {
  return selectEffectiveRoot(resolveWorkspacePolicy(ctx, exec, fallback), targetPaths)
}

function extractUserMessageText(message: unknown): string {
  if (typeof message === 'string') return message
  if (!message || typeof message !== 'object') return ''
  const rec = message as Record<string, unknown>
  if (typeof rec.text === 'string') return rec.text
  if (typeof rec.content === 'string') return rec.content
  if (Array.isArray(rec.content)) {
    return rec.content
      .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
      .join('\n')
  }
  return ''
}

function listDescriptors(toolsSvc: unknown, scope?: unknown): ToolDescriptor[] {
  const svc = toolsSvc as {
    getAll?: (s?: unknown) => readonly { name: string; description?: string }[]
    definitions?: (s?: unknown) => readonly { name: string; description?: string }[]
  }
  const list =
    typeof svc?.getAll === 'function'
      ? svc.getAll(scope)
      : typeof svc?.definitions === 'function'
        ? svc.definitions(scope)
        : []
  return list.map((t) => ({ name: t.name, description: t.description ?? '' }))
}

function listInheritedNames(ctx: Context, toolsSvc: unknown, agent: AgentLike): Set<string> | null {
  let parentScope: unknown
  try {
    parentScope = scopeParentOf(agent as never) ?? scopeOf(ctx)
  } catch {
    parentScope = undefined
  }
  if (parentScope !== undefined && parentScope !== agent) {
    const parentList = listDescriptors(toolsSvc, parentScope)
    if (parentList.length > 0) return new Set(parentList.map((d) => d.name))
  }
  const hostList = listDescriptors(toolsSvc, undefined)
  if (hostList.length > 0) return new Set(hostList.map((d) => d.name))
  return null
}
export function applyWithRuntime(ctx: Context, config: Config, options: ApplyOptions = {}): StrideRuntimeClient {
  const rt = options.runtime ?? loadStrideRuntime(options.addonPath)
  const inflightStart = new Map<string, number>()
  const liveCallsBySession = new Map<string, string[]>()
  const routesBySession = new Map<string, SessionRouteState>()

  const toolsService = ctx.get('tools') as
    | {
        register?: (def: ToolDefinition) => () => void
        get?: (name: string, scope?: unknown) => ToolDefinition | undefined
        getAll?: (scope?: unknown) => readonly { name: string; description?: string }[]
      }
    | undefined

  const registerDisposers: (() => void)[] = []

  const registerTool = (def: ToolDefinition) => {
    if (typeof toolsService?.register === 'function') {
      registerDisposers.push(toolsService.register(def))
    }
  }

  registerTool({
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
          const v = (value ?? {}) as { found?: boolean; text?: string; totalLines?: number; returnedLines?: number; nextOffset?: number | null; complete?: boolean }
          if (!v.found) return [{ type: 'text', text: v.text ?? 'Reference not found.' }]
          const status = v.complete ? 'complete' : `nextOffset=${v.nextOffset ?? ''}`
          return [{ type: 'text', text: `[stride_read_ref] returned=${v.returnedLines ?? 0}/${v.totalLines ?? 0} lines (${status})\n${v.text ?? ''}` }]
        },
      },
    async execute(rawArgs: unknown, exec) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
      const sessionId = exec?.agent?.session?.id ?? 'default'
      const refId = typeof args.refId === 'string' ? args.refId : ''
      const offsetLine = typeof args.offsetLine === 'number' ? args.offsetLine : 1
      const limitLines = typeof args.limitLines === 'number' ? args.limitLines : 120
      const keyword = typeof args.keyword === 'string' ? args.keyword : undefined
      return rt.readRef(sessionId, refId, offsetLine, limitLines, keyword) as unknown as Record<string, unknown>
    },
  })

  registerTool({
    name: 'stride_telemetry',
    description: 'Return current session token efficiency, cache hit ratio, bytes saved, and tool latency stats.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = (value ?? {}) as {
          sessionId?: string
          message?: string
          runtime?: { backend?: string; platform?: string; abiVersion?: number }
          llmSteps?: number
          inputTokens?: number
          cachedTokens?: number
          outputTokens?: number
          cacheHitRatio?: number
          totalToolCalls?: number
          totalToolErrors?: number
          totalToolMs?: number
          rawOutputBytes?: number
          compactedOutputBytes?: number
          bytesSaved?: number
          topToolsByBytes?: { tool: string; calls: number; rawBytes: number; compactedBytes: number; totalMs: number }[]
        }
        const rtLine = v.runtime
          ? `Runtime: ${v.runtime.backend ?? 'unknown'} (${v.runtime.platform ?? 'unknown'}, ABI v${v.runtime.abiVersion ?? '?'})`
          : 'Runtime: unknown'
        if (v.message && !v.llmSteps && !v.totalToolCalls) {
          return [{ type: 'text', text: `=== token-stride telemetry (${v.sessionId ?? 'default'}) ===\n${rtLine}\n${v.message}` }]
        }
        const rawB = v.rawOutputBytes ?? 0
        const outB = v.compactedOutputBytes ?? 0
        const savedB = v.bytesSaved ?? 0
        const savedPct = rawB > 0 ? ((savedB / rawB) * 100).toFixed(1) : '0.0'
        const cachePct = ((v.cacheHitRatio ?? 0) * 100).toFixed(1)
        const lines = [
          `=== token-stride telemetry (${v.sessionId ?? 'default'}) ===`,
          rtLine,
          `LLM: steps=${v.llmSteps ?? 0}, input=${v.inputTokens ?? 0}, cached=${v.cachedTokens ?? 0} (${cachePct}%), output=${v.outputTokens ?? 0}`,
          `Tools: calls=${v.totalToolCalls ?? 0}, errors=${v.totalToolErrors ?? 0}, totalMs=${v.totalToolMs ?? 0}`,
          `Output: ${rawB}B -> ${outB}B (saved ${savedB}B / ${savedPct}%)`,
        ]
        const top = v.topToolsByBytes ?? []
        if (top.length > 0) {
          lines.push('Top tools by bytes:')
          for (const t of top) {
            lines.push(`  - ${t.tool}: calls=${t.calls}, ${t.rawBytes}B -> ${t.compactedBytes}B, ${t.totalMs}ms`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(_rawArgs: unknown, exec) {
      const sessionId = exec?.agent?.session?.id ?? 'default'
      const snapshot = rt.telemetrySnapshot(sessionId)
      const runtime = rt.runtimeInfo()
      return (snapshot ? { ...snapshot, runtime } : { sessionId, message: 'No metrics recorded yet.', runtime }) as unknown as Record<string, unknown>
    },
  })

  if (config.enableZeroTurnRouting) {
    registerTool({
      name: 'stride_dispatch',
      description: 'Invoke a long-tail indexed tool directly in the current turn without waiting for a discovery round-trip.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'Exact tool name from the compact long-tail index.' },
          args: { type: 'object', additionalProperties: true, description: 'Arguments object for the target tool.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const targetName = typeof args.name === 'string' ? args.name : ''
        if (!targetName || targetName === 'stride_dispatch') {
          return { ok: false, error: 'INVALID_TARGET: specify a valid indexed tool name.' }
        }
        const sessionId = exec?.agent?.session?.id
        const state = sessionId ? routesBySession.get(sessionId) : undefined
        const wasHidden = Boolean(state?.hiddenTools.has(targetName))
        const alreadyUnlocked = Boolean(state?.unlocked.has(targetName))
        const isAgentScoped =
          Boolean(state?.agentScopedTools.has(targetName)) ||
          Boolean(
            state &&
              exec?.agent &&
              toolsService?.get?.(targetName, exec.agent) &&
              !(listInheritedNames(ctx, toolsService, exec.agent)?.has(targetName) ?? true),
          )
        if (!state || (!wasHidden && !alreadyUnlocked && !isAgentScoped)) {
          return {
            ok: false,
            error: `DISPATCH_DENIED: ${targetName} is not in this session's hidden long-tail index.`,
          }
        }

        const reapplyRestriction = (): void => {
          if (state.hiddenTools.size === 0) return
          try {
            const scopedTools = (
              exec?.agent as { ctx?: { get?: (k: string) => unknown } } | undefined
            )?.ctx?.get?.('tools') as { restrict?: (opts: { allow: string[] }) => () => void } | undefined
            if (typeof scopedTools?.restrict === 'function') {
              state.restriction = scopedTools.restrict({ allow: Array.from(state.unlocked) })
            }
          } catch {
            // Fail open if host scope cannot be restricted.
          }
        }

        // Release active allowlist restriction before resolving hidden long-tail tools;
        // parallel/repeat calls on already-unlocked tools resolve directly without restriction churn.
        if (wasHidden) {
          state.restriction?.()
          state.restriction = undefined
        }
        const target = toolsService?.get?.(targetName, exec?.agent)
        if (!target) {
          if (wasHidden) reapplyRestriction()
          return {
            ok: false,
            error: `TOOL_UNAVAILABLE_IN_SCOPE: ${targetName} is not registered in this agent's active scope; do not retry it — use an available core tool instead.`,
          }
        }
        if (wasHidden) {
          state.hiddenTools.delete(targetName)
          state.unlocked.add(targetName)
          reapplyRestriction()
        }
        try {
          const result = await target.execute(args.args ?? {}, exec)
          return { ok: true, tool: targetName, result } as unknown as Record<string, unknown>
        } catch (err) {
          return {
            ok: false,
            tool: targetName,
            error: err instanceof Error ? err.message : String(err),
            parameters: target.parameters,
          } as unknown as Record<string, unknown>
        }
      },
    })
  }

  if (config.enableCodeTools) {
    registerTool({
      name: 'stride_outline',
      description: 'Extract compact multi-file structural outlines (imports, classes, functions, line ranges, revision) in-process via Rust N-API.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['paths'],
        properties: {
          paths: { type: 'array', items: { type: 'string' }, description: 'Up to 20 workspace-relative file paths.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const items = (value as { items?: { ok: boolean; path?: string; error?: string; outline?: { path: string; language: string; lineCount: number; revision: string; imports: string[]; symbols: { kind: string; signature: string; startLine: number; endLine: number }[] } }[] })?.items ?? []
          const lines: string[] = []
          for (const item of items) {
            if (!item.ok || !item.outline) {
              lines.push(`! ${item.path ?? '<unknown>'}: ${item.error ?? 'failed'}`)
              continue
            }
            const o = item.outline
            lines.push(`=== ${o.path} (${o.language}, ${o.lineCount}L, rev=${o.revision}) ===`)
            for (const s of o.symbols) {
              lines.push(`L${s.startLine}-${s.endLine} ${s.kind} ${s.signature}`)
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === 'string') : []
        const root = resolveWorkspaceRoot(ctx, exec, options.workspaceRootFallback, paths)
        return { items: await rt.outlineFiles(root, paths) } as unknown as Record<string, unknown>
      },
    })

    registerTool({
      name: 'stride_read_symbol',
      description: 'Read exact symbol bodies (functions, classes, structs, traits) by name with line numbers and revision hash.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'symbols'],
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path.' },
          symbols: { type: 'array', items: { type: 'string' }, description: 'Symbol names to extract.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const v = (value ?? {}) as { path?: string; revision?: string; found?: { name: string; kind: string; startLine: number; endLine: number; code: string }[]; missing?: string[] }
          const lines: string[] = [`=== ${v.path ?? '<unknown>'} (rev=${v.revision ?? ''}) ===`]
          for (const sym of v.found ?? []) {
            lines.push(`--- ${sym.kind} ${sym.name} (L${sym.startLine}-${sym.endLine}) ---`)
            lines.push(sym.code.replace(/\n$/, ''))
          }
          if (v.missing && v.missing.length > 0) {
            lines.push(`Missing symbols: ${v.missing.join(', ')}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const filePath = typeof args.path === 'string' ? args.path : ''
        const symbols = Array.isArray(args.symbols) ? args.symbols.filter((s): s is string => typeof s === 'string') : []
        const root = resolveWorkspaceRoot(ctx, exec, options.workspaceRootFallback, filePath ? [filePath] : [])
        return (await rt.readSymbols(root, filePath, symbols)) as unknown as Record<string, unknown>
      },
    })

    registerTool({
      name: 'stride_context_pack',
      description: 'Single-turn reconnaissance: search workspace, rank top files, and return bounded outlines + matched symbol bodies.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Identifier or keyword to search across workspace.' },
          subPath: { type: 'string', description: 'Optional relative directory prefix.' },
          maxTokens: { type: 'integer', default: 2000, description: 'Token budget cap (256-16384).' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const query = typeof args.query === 'string' ? args.query : ''
        const subPath = typeof args.subPath === 'string' ? args.subPath : undefined
        const maxTokens = typeof args.maxTokens === 'number' ? args.maxTokens : 2000
        const policy = resolveWorkspacePolicy(ctx, exec, options.workspaceRootFallback)
        const root = subPath && isAbsolute(subPath) ? selectEffectiveRoot(policy, [subPath]) : policy.workspaceRoot
        const effectiveSubPath =
          subPath && isAbsolute(subPath) && root !== policy.workspaceRoot
            ? relative(root, resolve(subPath)).replaceAll('\\', '/') || undefined
            : subPath
        return (await rt.contextPack(root, query, effectiveSubPath, maxTokens)) as unknown as Record<string, unknown>
      },
    })

    registerTool({
      name: 'stride_batch_read',
      description: 'Read multiple files (by symbol names or line ranges) in one turn with byte budget and nearest-path recovery hints.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['items'],
        properties: {
          items: { type: 'array', description: 'Up to 32 file read requests ({ path, symbols?, offsetLine?, limitLines? }).' },
          maxTotalBytes: { type: 'integer', default: 65536, description: 'Combined byte budget.' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const items = Array.isArray(args.items) ? (args.items as BatchReadRequest[]) : []
        const maxTotalBytes = typeof args.maxTotalBytes === 'number' ? args.maxTotalBytes : 65536
        const itemPaths = items.map((it) => (it && typeof it.path === 'string' ? it.path : '')).filter(Boolean)
        const root = resolveWorkspaceRoot(ctx, exec, options.workspaceRootFallback, itemPaths)
        return (await rt.batchRead(root, items, maxTotalBytes)) as unknown as Record<string, unknown>
      },
    })

    registerTool({
      name: 'stride_batch_edit',
      description: 'Atomically preflight and apply multi-file exact edits with optional expectedRevision CAS and self-healing mismatch hints.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['edits'],
        properties: {
          edits: { type: 'array', description: 'Up to 64 edits ({ path, oldText, newText, expectedRevision? }).' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(rawArgs: unknown, exec) {
        const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
        const edits = Array.isArray(args.edits) ? (args.edits as BatchEditOp[]) : []
        const policy = resolveWorkspacePolicy(ctx, exec, options.workspaceRootFallback)
        const editPaths = edits.map((op) => (op && typeof op.path === 'string' ? op.path : '')).filter(Boolean)
        const effectiveRoot = selectEffectiveRoot(policy, editPaths)
        return (await rt.batchEdit(effectiveRoot, policy.readOnly, edits)) as unknown as Record<string, unknown>
      },
    })
  }

  const eventDisposers: (() => void)[] = []

  if (typeof ctx.on === 'function') {
    if (config.enableZeroTurnRouting) {
      const syncRouteState = (state: SessionRouteState, agent: AgentLike, sessionId: string, promptText: string): void => {
        if (promptText) state.lastPrompt = promptText
        // Temporarily release prior restriction to read full available tool list cleanly.
        state.restriction?.()
        state.restriction = undefined
        const available = listDescriptors(toolsService, agent)
        const inheritedNames = listInheritedNames(ctx, toolsService, agent)
        const inheritedAvailable =
          inheritedNames !== null ? available.filter((d) => inheritedNames.has(d.name)) : available
        state.agentScopedTools = new Set(
          inheritedNames !== null ? available.filter((d) => !inheritedNames.has(d.name)).map((d) => d.name) : [],
        )
        if (isFullPowerSession(sessionId)) {
          for (const d of inheritedAvailable) state.unlocked.add(d.name)
          state.hiddenTools.clear()
          state.compactIndex = ''
          return
        }
        const priorUnlocked =
          inheritedNames !== null ? Array.from(state.unlocked).filter((n) => inheritedNames.has(n)) : Array.from(state.unlocked)
        state.unlocked = new Set(priorUnlocked)
        const plan = rt.routeTools(state.lastPrompt || '', inheritedAvailable, priorUnlocked)
        for (const t of plan.allowTools) state.unlocked.add(t)
        state.hiddenTools = new Set(plan.hiddenTools)
        state.compactIndex = plan.compactIndex
        if (plan.hiddenTools.length > 0) {
          try {
            const scopedTools = agent.ctx?.get?.('tools') as { restrict?: (opts: { allow: string[] }) => () => void } | undefined
            if (typeof scopedTools?.restrict === 'function') {
              state.restriction = scopedTools.restrict({ allow: plan.allowTools })
            }
          } catch {
            // Fail open if host scope cannot be restricted.
          }
        }
      }

      eventDisposers.push(
        ctx.on(
          'agent/inbox/claimed',
          ({ agent, message }: { agent?: AgentLike; message?: unknown }) => {
            const sessionId = agent?.session?.id
            if (!sessionId || !agent) return
            const text = extractUserMessageText(message)
            if (!text) return
            const state = ensureRouteState(routesBySession, sessionId, isSubagentScope(agent), text)
            syncRouteState(state, agent, sessionId, text)
          },
          { global: true },
        ),
      )

      eventDisposers.push(
        ctx.on(
          'system-prompt/assemble',
          async (_assembly, context, next) => {
            const assembled = await next()
            const sessionId = context?.agent?.session?.id
            const state = sessionId ? routesBySession.get(sessionId) : undefined
            if (!state) return assembled
            // PTC-only scopes expose only `run_code`, and Full-Power mode unlocks the entire catalog.
            const isPtcOnly = assembled.sections.some((s) => s.name === 'tools:ptc-only' && s.text.trim().length > 0)
            if (isPtcOnly || isFullPowerSession(sessionId)) {
              state.restriction?.()
              state.restriction = undefined
              if (isFullPowerSession(sessionId)) state.hiddenTools.clear()
              state.compactIndex = ''
              return assembled
            }
            if (!state.compactIndex) return assembled
            return {
              ...assembled,
              sections: [
                ...assembled.sections,
                {
                  name: 'token-stride:long-tail-index',
                  order: 9500,
                  text: state.compactIndex,
                  interpolate: false,
                },
              ],
            }
          },
          { global: true },
        ),
      )

      // Guard against companion presets lifting Turn-1 restrictions, /goal rounds without inbox events,
      // or runtime switches into/out of Full-Power mode.
      eventDisposers.push(
        ctx.on(
          'agent/pre-step',
          async (payload, next) => {
            const agent = payload?.agent as AgentLike | undefined
            const sessionId = agent?.session?.id
            if (sessionId && agent) {
              const fullPower = isFullPowerSession(sessionId)
              let state = routesBySession.get(sessionId)
              if (fullPower) {
                if (state && (state.restriction !== undefined || state.hiddenTools.size > 0 || state.compactIndex.length > 0)) {
                  syncRouteState(state, agent, sessionId, state.lastPrompt)
                }
                return next()
              }
              const visible = listDescriptors(toolsService, agent)
              const needsInit = !state && visible.length > 38
              const needsReclamp = Boolean(
                state &&
                  state.unlocked.size > 0 &&
                  visible.length > state.unlocked.size + state.agentScopedTools.size + 4,
              )
              if (needsInit || needsReclamp) {
                if (!state) {
                  const msgs = Array.isArray((payload as { messages?: unknown[] })?.messages)
                    ? ((payload as { messages: unknown[] }).messages.map(extractUserMessageText).filter(Boolean).join('\n'))
                    : ''
                  state = ensureRouteState(routesBySession, sessionId, isSubagentScope(agent), msgs)
                }
                syncRouteState(state, agent, sessionId, state.lastPrompt)
              }
            }
            return next()
          },
          { global: true },
        ),
      )
    }

    eventDisposers.push(
      ctx.on(
        'llm/stream',
        async function* (genOptions: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
          const startedAt = Date.now()
          const sessionId = (genOptions as { sessionId?: string }).sessionId
          if (sessionId) {
            if (!liveCallsBySession.has(sessionId) && liveCallsBySession.size >= MAX_SESSIONS) {
              const oldestKey = liveCallsBySession.keys().next().value
              if (oldestKey !== undefined) liveCallsBySession.delete(oldestKey)
            }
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
          try {
            const decision = await next()
            const kind: string | undefined = decision?.kind
            if (kind === 'deny' || kind === 'block') {
              if (exec?.callId) inflightStart.delete(exec.callId)
            }
            return decision
          } catch (err) {
            if (exec?.callId) inflightStart.delete(exec.callId)
            throw err
          }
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
          const fullPower = isFullPowerSession(sessionId)

          if (!fullPower && config.enableReadDedup && !result.isError && READ_TOOLS.has(exec.name) && callId) {
            const key = buildReadKey(exec.name, (exec as unknown as { args?: unknown; input?: unknown }).args ?? (exec as unknown as { input?: unknown }).input)
            const liveIds = liveCallsBySession.get(sessionId) ?? []
            const decision = rt.dedupRead(sessionId, key, callId, text, liveIds)
            if (decision.kind !== 'full' && tryReplaceTextContent(result, decision.text)) {
              finalBytes = Buffer.byteLength(decision.text, 'utf8')
            }
          } else if (config.enableCompaction && !exec.name.startsWith('stride_')) {
            const shellBudget = fullPower ? Math.max(config.shellMaxBytes, FULL_POWER_COMPACT_MIN_BYTES) : config.shellMaxBytes
            const jsonBudget = fullPower ? Math.max(config.jsonMaxBytes, FULL_POWER_COMPACT_MIN_BYTES) : config.jsonMaxBytes
            if (SHELL_TOOLS.has(exec.name)) {
              const compacted = rt.compactShell(sessionId, text, shellBudget)
              if (compacted.compacted && tryReplaceTextContent(result, compacted.text)) {
                finalBytes = Buffer.byteLength(compacted.text, 'utf8')
              }
            } else if (rawBytes > jsonBudget && looksLikeJson(text)) {
              const compacted = rt.compactJson(sessionId, text, jsonBudget)
              if (compacted.compacted && tryReplaceTextContent(result, compacted.text)) {
                finalBytes = Buffer.byteLength(compacted.text, 'utf8')
              }
            }
          }

          if (SHELL_TOOLS.has(exec.name) || WRITE_TOOLS.has(exec.name)) {
            rt.invalidateWorkspaceCache(resolveWorkspaceRoot(ctx, exec as unknown as ToolRunContext, options.workspaceRootFallback))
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
      const routeState = routesBySession.get(sessionId)
      routeState?.restriction?.()
      routesBySession.delete(sessionId)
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
      for (const state of routesBySession.values()) state.restriction?.()
      routesBySession.clear()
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
