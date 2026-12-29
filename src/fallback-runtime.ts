/**
 * Zero-dependency pure-JS fallback runtime implementing `RawStrideRuntime`.
 * Used automatically when no prebuilt native addon (`stride_core.node`) exists
 * for the current platform (e.g. macOS or ARM targets), preserving identical
 * security boundaries (symlink checks, credential firewall, fail-closed batch
 * edits, DSH control-plane protection) with zero host crash risk.
 */
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  BatchEditOp,
  BatchReadRequest,
  RawStrideRuntime,
  ToolDescriptor,
} from './native.js'

const MAX_SESSIONS = 256
const MAX_TOOLS_PER_SESSION = 128
const MAX_REFS_PER_SESSION = 64
const MAX_REF_BYTES_PER_SESSION = 32 * 1024 * 1024
const MAX_DEDUP_RECORDS = 48
const MAX_DEDUP_BYTES_PER_SESSION = 4 * 1024 * 1024
const MAX_INDEX_ROOTS = 8
const MAX_INDEX_FILES = 4096
const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_TOTAL_BYTES = 32 * 1024 * 1024
const CACHE_TTL_MS = 5000

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  'coverage',
  '.venv',
  '__pycache__',
  '.dsh-ops',
])

const CORE_TOOLS = new Set([
  'run_code',
  'exit_plan_mode',
  'ask_user_question',
  'subagent',
  'subagent_fork',
  'wait_agent',
  'list_agents',
  'list_subagent_models',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'send_message',
  'workflow',
  'skill',
  'read_image',
  'job_list',
  'job_output',
  'job_kill',
  'todo_write',
  'create_goal',
  'get_goal',
  'update_goal',
  'present',
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'shell',
  'run_command',
  'ops_inspect_local_file',
  'ops_glob',
  'ops_grep',
  'stride_outline',
  'stride_read_symbol',
  'stride_context_pack',
  'stride_batch_read',
  'stride_read_ref',
  'stride_telemetry',
  'stride_dispatch',
])

const WRITE_TOOLS = [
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
]

const SHELL_TOOLS = ['bash', 'pwsh', 'ops_bash', 'shell', 'run_command']
const DOC_TOOLS = [
  'ops_read_pdf',
  'ops_read_docx',
  'ops_read_table',
  'document_render',
  'document_convert',
  'document_recalculate',
]

const ROUTER_STOPWORDS = new Set([
  'tool',
  'list',
  'read',
  'get',
  'set',
  'open',
  'close',
  'edit',
  'view',
  'create',
  'update',
  'delete',
  'remove',
  'enter',
  'exit',
  'send',
  'status',
  'tree',
  'pull',
  'reply',
  'tasks',
  'event',
  'code',
])

const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const U64_MASK = 0xffffffffffffffffn
// oxlint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
// oxlint-disable-next-line no-control-regex
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function sliceCodePoints(text: string, maxChars: number): string {
  const cps = [...text]
  return cps.length <= maxChars ? text : cps.slice(0, maxChars).join('')
}

function fnv1aHex(input: string): string {
  const bytes = Buffer.from(input, 'utf8')
  let hash = FNV_OFFSET
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i] ?? 0)
    hash = (hash * FNV_PRIME) & U64_MASK
  }
  return hash.toString(16).padStart(16, '0')
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

function evictOldest<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function isCredentialPath(relPath: string): boolean {
  const lower = relPath.replaceAll('\\', '/').toLowerCase()
  const fileName = lower.slice(lower.lastIndexOf('/') + 1)
  if (
    lower.includes('/.aws/') ||
    lower.startsWith('.aws/') ||
    lower.includes('/.ssh/') ||
    lower.startsWith('.ssh/')
  ) {
    return true
  }
  return (
    fileName === '.env' ||
    fileName.startsWith('.env.') ||
    fileName === '.npmrc' ||
    fileName === '.netrc' ||
    fileName === '.pypirc' ||
    fileName === '.git-credentials' ||
    fileName === 'kubeconfig' ||
    fileName.endsWith('.pem') ||
    fileName.endsWith('.key') ||
    fileName.endsWith('.pfx') ||
    fileName.endsWith('.p12') ||
    fileName.endsWith('.jks') ||
    fileName === 'id_rsa' ||
    fileName === 'id_ed25519' ||
    fileName === 'credentials.json' ||
    fileName === 'secrets.json'
  )
}

function isInsideRoot(canonicalRoot: string, targetPath: string): boolean {
  const rel = relative(canonicalRoot, targetPath)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${sep}`)
}

function ensureNoSymlinkComponents(canonicalRoot: string, candidate: string): string | null {
  if (!isInsideRoot(canonicalRoot, candidate)) return null
  const rel = relative(canonicalRoot, candidate)
  if (!rel) return null
  const parts = rel.split(sep).filter(Boolean)
  let cur = canonicalRoot
  for (const part of parts) {
    cur = join(cur, part)
    try {
      if (lstatSync(cur).isSymbolicLink()) {
        return `POLICY_DENIED: symlink component rejected: ${rel}`
      }
    } catch {
      break
    }
  }
  return null
}

function resolveSafePath(
  workspaceRoot: string,
  relOrAbs: string,
): { ok: true; fullPath: string; relPath: string } | { ok: false; error: string } {
  if (!relOrAbs || relOrAbs.includes('\0')) {
    return { ok: false, error: 'INVALID_PATH: path cannot be empty or contain null bytes' }
  }
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync(workspaceRoot)
  } catch (err) {
    return { ok: false, error: `INVALID_WORKSPACE: ${err instanceof Error ? err.message : String(err)}` }
  }
  let candidate: string
  if (isAbsolute(relOrAbs)) {
    candidate = resolve(relOrAbs)
  } else {
    const normalizedParts = relOrAbs.replaceAll('\\', '/').split('/')
    if (normalizedParts.some((p) => p === '..')) {
      return { ok: false, error: `POLICY_DENIED: path traversal rejected: ${relOrAbs}` }
    }
    candidate = resolve(canonicalRoot, relOrAbs)
  }

  const symlinkErr = ensureNoSymlinkComponents(canonicalRoot, candidate)
  if (symlinkErr) return { ok: false, error: symlinkErr }
  try {
    if (lstatSync(candidate).isSymbolicLink()) {
      return { ok: false, error: `POLICY_DENIED: symlink target rejected: ${relOrAbs}` }
    }
  } catch {
    // Missing target falls through to NOT_FOUND below.
  }

  let canonicalTarget: string
  try {
    canonicalTarget = realpathSync(candidate)
  } catch (err) {
    return { ok: false, error: `NOT_FOUND: ${relOrAbs} (${err instanceof Error ? err.message : String(err)})` }
  }

  if (!isInsideRoot(canonicalRoot, canonicalTarget)) {
    return { ok: false, error: `POLICY_DENIED: path escapes workspace root: ${relOrAbs}` }
  }

  const relPath = relative(canonicalRoot, canonicalTarget).replaceAll('\\', '/')
  if (isCredentialPath(relPath) || isCredentialPath(canonicalTarget)) {
    return { ok: false, error: 'CREDENTIAL_DENIED: reading or writing credential files is blocked' }
  }
  return { ok: true, fullPath: canonicalTarget, relPath }
}

function readSafeUtf8(
  workspaceRoot: string,
  relOrAbs: string,
): { ok: true; relPath: string; content: string } | { ok: false; error: string } {
  const resolved = resolveSafePath(workspaceRoot, relOrAbs)
  if (!resolved.ok) return resolved
  try {
    const st = statSync(resolved.fullPath)
    if (st.isDirectory()) return { ok: false, error: `IO_ERROR: ${resolved.relPath} is a directory` }
    if (st.size > MAX_READ_BYTES) {
      return { ok: false, error: `IO_ERROR: ${resolved.relPath} exceeds ${MAX_READ_BYTES} bytes limit` }
    }
    let content: string
    try {
      content = UTF8_DECODER.decode(readFileSync(resolved.fullPath))
    } catch {
      return { ok: false, error: `ERR_INVALID_ENCODING: ${resolved.relPath} is not valid UTF-8` }
    }
    return { ok: true, relPath: resolved.relPath, content }
  } catch (err) {
    return { ok: false, error: `IO_ERROR: ${err instanceof Error ? err.message : String(err)}` }
  }
}

interface ToolStats {
  calls: number
  errors: number
  totalMs: number
  rawBytes: number
  compactedBytes: number
}

interface SessionTelemetry {
  llmSteps: number
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  totalLlmMs: number
  tools: Map<string, ToolStats>
}

interface SessionRefs {
  seq: number
  totalBytes: number
  items: Map<string, string>
}

interface DedupEntry {
  key: string
  callId: string
  contentHash: string
  content: string
}

interface SessionDedup {
  totalBytes: number
  records: DedupEntry[]
}

interface IndexedFile {
  relPath: string
  bytes: number
  modifiedMs: number
}

interface SymbolEntry {
  kind: string
  name: string
  signature: string
  startLine: number
  endLine: number
}

interface FileOutline {
  path: string
  language: string
  lineCount: number
  revision: string
  imports: string[]
  symbols: SymbolEntry[]
}

function detectLanguage(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.mts')) return 'typescript'
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) return 'javascript'
  if (lower.endsWith('.rs')) return 'rust'
  if (lower.endsWith('.py')) return 'python'
  if (lower.endsWith('.go')) return 'go'
  if (lower.endsWith('.json')) return 'json'
  return 'text'
}

function parseDeclHeader(lang: string, trimmed: string): { kind: string; name: string } | null {
  let m: RegExpMatchArray | null = null
  if (lang === 'typescript' || lang === 'javascript') {
    m = trimmed.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/)
    if (m && m[1] && m[2]) return { kind: m[1], name: m[2] }
    m = trimmed.match(/^(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/)
    if (m && m[1]) return { kind: 'function', name: m[1] }
  } else if (lang === 'rust') {
    m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/)
    if (m && m[1] && m[2]) return { kind: m[1], name: m[2] }
    m = trimmed.match(/^impl(?:<[^>]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_:<>]*\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)/)
    if (m && m[1]) return { kind: 'impl', name: m[1] }
  } else if (lang === 'python') {
    m = trimmed.match(/^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/)
    if (m && m[1] && m[2]) return { kind: m[1], name: m[2] }
  } else if (lang === 'go') {
    m = trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/)
    if (m && m[1]) return { kind: 'func', name: m[1] }
    m = trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)/)
    if (m && m[1] && m[2]) return { kind: m[2], name: m[1] }
  }
  return null
}

function findBraceBlockEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0
  let seenOpen = false
  let inBlockComment = false
  let quote: string | null = null
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i] ?? ''
    for (let j = 0; j < line.length; j++) {
      const ch = line[j] ?? ''
      const next = line[j + 1] ?? ''
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          j++
        }
        continue
      }
      if (quote !== null) {
        if (ch === '\\') {
          j++
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '/' && next === '/') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        j++
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        continue
      }
      if (ch === '{') {
        depth++
        seenOpen = true
      } else if (ch === '}' && seenOpen) {
        depth--
        if (depth === 0) return i
      }
    }
    if (!seenOpen && line.trimEnd().endsWith(';')) return i
  }
  return Math.min(startIdx + 1, lines.length - 1)
}

function findIndentBlockEnd(lines: readonly string[], startIdx: number): number {
  const baseLine = lines[startIdx] ?? ''
  const baseIndent = baseLine.length - baseLine.trimStart().length
  let lastContent = startIdx
  for (let i = startIdx + 1; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    if (!raw.trim()) continue
    const indent = raw.length - raw.trimStart().length
    if (indent <= baseIndent) break
    lastContent = i
  }
  return lastContent
}

function extractOutline(path: string, content: string): FileOutline {
  const language = detectLanguage(path)
  const lines = content.split(/\r?\n/)
  const imports: string[] = []
  const symbols: SymbolEntry[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue
    if (
      (language === 'typescript' || language === 'javascript') && trimmed.startsWith('import ') ||
      language === 'rust' && trimmed.startsWith('use ') ||
      language === 'python' && (trimmed.startsWith('import ') || trimmed.startsWith('from ')) ||
      language === 'go' && trimmed.startsWith('import ')
    ) {
      if (imports.length < 20) imports.push(sliceCodePoints(trimmed, 120))
      continue
    }
    const decl = parseDeclHeader(language, trimmed)
    if (decl) {
      const endIdx = language === 'python' ? findIndentBlockEnd(lines, i) : findBraceBlockEnd(lines, i)
      symbols.push({
        kind: decl.kind,
        name: decl.name,
        signature: sliceCodePoints(trimmed, 140),
        startLine: i + 1,
        endLine: endIdx + 1,
      })
    }
  }
  return {
    path,
    language,
    lineCount: lines.length,
    revision: fnv1aHex(content),
    imports,
    symbols,
  }
}

function extractSymbols(path: string, content: string, requested: readonly string[]) {
  const outline = extractOutline(path, content)
  const lines = content.split(/\r?\n/)
  const found: { name: string; kind: string; startLine: number; endLine: number; code: string }[] = []
  const missing: string[] = []
  for (const req of requested) {
    const sym = outline.symbols.find((s) => s.name === req)
    if (!sym) {
      missing.push(req)
      continue
    }
    const startIdx = Math.max(0, sym.startLine - 1)
    const endIdx = Math.min(lines.length, sym.endLine)
    const code = lines
      .slice(startIdx, endIdx)
      .map((l, i) => `${startIdx + i + 1} | ${l}`)
      .join('\n')
    found.push({
      name: sym.name,
      kind: sym.kind,
      startLine: sym.startLine,
      endLine: endIdx,
      code: `${code}\n`,
    })
  }
  return { path, revision: outline.revision, found, missing }
}

function levenshtein(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] ?? 0
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j] ?? 0
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[j] = Math.min((dp[j] ?? 0) + 1, (dp[j - 1] ?? 0) + 1, prev + cost)
      prev = tmp
    }
  }
  return dp[b.length] ?? 0
}

function summarizeJsonValue(val: unknown, depth: number): unknown {
  if (val === null || val === undefined) return val
  if (typeof val === 'string') {
    const cps = [...val]
    return cps.length > 120 ? `${cps.slice(0, 119).join('')}…` : val
  }
  if (typeof val !== 'object') return val
  if (depth >= 3) return Array.isArray(val) ? `[array(${val.length})]` : '{object}'
  if (Array.isArray(val)) {
    const sample = val.slice(0, 2).map((it) => summarizeJsonValue(it, depth + 1))
    return val.length > 2 ? [...sample, `...(+${val.length - 2} items)`] : sample
  }
  const out: Record<string, unknown> = {}
  const entries = Object.entries(val as Record<string, unknown>)
  for (const [k, v] of entries.slice(0, 16)) {
    if (v === '' || v === null || v === undefined) continue
    out[k] = summarizeJsonValue(v, depth + 1)
  }
  if (entries.length > 16) out.__truncatedKeys = entries.length - 16
  return out
}

function slimDescription(raw: string, maxChars: number): string {
  const firstLine = (raw.split(/\r?\n/, 1)[0] ?? '').trim().replaceAll(/\s+/g, ' ')
  const limit = Math.max(24, maxChars)
  const cps = [...firstLine]
  return cps.length <= limit ? firstLine : `${cps.slice(0, limit - 1).join('')}…`
}

export class JsFallbackStrideRuntime implements RawStrideRuntime {
  private disposed = false
  private readonly telemetry = new Map<string, SessionTelemetry>()
  private readonly refs = new Map<string, SessionRefs>()
  private readonly dedup = new Map<string, SessionDedup>()
  private readonly indexCache = new Map<string, { scannedAt: number; files: IndexedFile[] }>()

  abiVersion(): number {
    return 5
  }

  private ensureTelemetry(sessionId: string): SessionTelemetry {
    let rec = this.telemetry.get(sessionId)
    if (!rec) {
      evictOldest(this.telemetry, MAX_SESSIONS)
      rec = { llmSteps: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalLlmMs: 0, tools: new Map() }
      this.telemetry.set(sessionId, rec)
    }
    return rec
  }

  recordLlmStep(sessionId: string, inputTokens: number, cachedTokens: number, outputTokens: number, durationMs: number): void {
    if (this.disposed) return
    const rec = this.ensureTelemetry(sessionId)
    rec.llmSteps++
    rec.inputTokens += inputTokens
    rec.cachedTokens += cachedTokens
    rec.outputTokens += outputTokens
    rec.totalLlmMs += durationMs
  }

  recordToolCall(sessionId: string, toolName: string, durationMs: number, rawBytes: number, compactedBytes: number, isError: boolean): void {
    if (this.disposed) return
    const rec = this.ensureTelemetry(sessionId)
    let st = rec.tools.get(toolName)
    if (!st) {
      if (rec.tools.size >= MAX_TOOLS_PER_SESSION) return
      st = { calls: 0, errors: 0, totalMs: 0, rawBytes: 0, compactedBytes: 0 }
      rec.tools.set(toolName, st)
    }
    st.calls++
    if (isError) st.errors++
    st.totalMs += durationMs
    st.rawBytes += rawBytes
    st.compactedBytes += compactedBytes
  }

  telemetrySnapshotJson(sessionId: string): string | null {
    const rec = this.telemetry.get(sessionId)
    if (!rec) return null
    let totalToolCalls = 0
    let totalToolErrors = 0
    let totalToolMs = 0
    let rawOutputBytes = 0
    let compactedOutputBytes = 0
    const entries: { tool: string; calls: number; errors: number; totalMs: number; rawBytes: number; compactedBytes: number }[] = []
    for (const [tool, s] of rec.tools) {
      totalToolCalls += s.calls
      totalToolErrors += s.errors
      totalToolMs += s.totalMs
      rawOutputBytes += s.rawBytes
      compactedOutputBytes += s.compactedBytes
      entries.push({ tool, ...s })
    }
    const cacheHitRatio = rec.inputTokens > 0 ? Number((rec.cachedTokens / rec.inputTokens).toFixed(4)) : 0
    return JSON.stringify({
      sessionId,
      llmSteps: rec.llmSteps,
      inputTokens: rec.inputTokens,
      cachedTokens: rec.cachedTokens,
      outputTokens: rec.outputTokens,
      cacheHitRatio,
      totalLlmMs: rec.totalLlmMs,
      totalToolCalls,
      totalToolErrors,
      totalToolMs,
      rawOutputBytes,
      compactedOutputBytes,
      bytesSaved: Math.max(0, rawOutputBytes - compactedOutputBytes),
      topToolsByBytes: [...entries].sort((a, b) => b.rawBytes - a.rawBytes).slice(0, 5),
      topToolsByMs: [...entries].sort((a, b) => b.totalMs - a.totalMs).slice(0, 5),
    })
  }

  private putRef(sessionId: string, raw: string): string {
    let bucket = this.refs.get(sessionId)
    if (!bucket) {
      evictOldest(this.refs, MAX_SESSIONS)
      bucket = { seq: 0, totalBytes: 0, items: new Map() }
      this.refs.set(sessionId, bucket)
    }
    bucket.seq++
    const refId = `ref:out-${String(bucket.seq).padStart(3, '0')}`
    const maxSingle = Math.floor(MAX_REF_BYTES_PER_SESSION / 2)
    const stored = truncateUtf8(raw, maxSingle)
    const bytes = byteLen(stored)
    while (bucket.items.size >= MAX_REFS_PER_SESSION || bucket.totalBytes + bytes > MAX_REF_BYTES_PER_SESSION) {
      const oldest = bucket.items.keys().next().value
      if (oldest === undefined) break
      const prev = bucket.items.get(oldest)
      if (prev !== undefined) bucket.totalBytes = Math.max(0, bucket.totalBytes - byteLen(prev))
      bucket.items.delete(oldest)
    }
    bucket.totalBytes += bytes
    bucket.items.set(refId, stored)
    return refId
  }

  compactShellJson(sessionId: string, raw: string, maxBytes: number): string {
    const rawBytes = byteLen(raw)
    if (rawBytes <= maxBytes) {
      return JSON.stringify({ compacted: false, kind: 'raw', text: raw, rawBytes, compactedBytes: rawBytes, refId: null })
    }
    const cleaned = raw
      .replaceAll(OSC_RE, '')
      .replaceAll(ANSI_RE, '')
      .split('\n')
      .map((rawLine) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        return line.includes('\r') ? line.slice(line.lastIndexOf('\r') + 1) : line
      })
    const joinedCleaned = cleaned.join('\n')
    if (byteLen(joinedCleaned) <= maxBytes) {
      const normalized = raw.replaceAll('\r\n', '\n')
      const compacted = joinedCleaned !== normalized && byteLen(joinedCleaned) < rawBytes
      return JSON.stringify({ compacted, kind: 'shell-clean', text: joinedCleaned, rawBytes, compactedBytes: byteLen(joinedCleaned), refId: null })
    }
    const refId = this.putRef(sessionId, raw)
    const isTestLog = cleaned.some((l) => /test result:|FAIL|FAILED|passed;|assertion/i.test(l))
    let body: string
    let kind: string
    if (isTestLog) {
      kind = 'test-log'
      const important = cleaned.filter((l) => /FAIL|ERROR|panic|assertion|left:|right:|test result:/i.test(l))
      const folded = cleaned.length - important.length
      body = `[token-stride compacted ${kind}, folded ${folded} lines, full output in ${refId}]\n${important.slice(0, 60).join('\n')}`
    } else {
      kind = 'head-tail'
      const half = Math.max(8, Math.floor((maxBytes - 160) / 2))
      const joined = cleaned.join('\n')
      let head = truncateUtf8(joined, half)
      const lastNl = head.lastIndexOf('\n')
      if (lastNl >= Math.floor(head.length / 2)) head = head.slice(0, lastNl)
      const tail = cleaned.slice(-20).join('\n')
      body = `[token-stride compacted ${kind}, ${cleaned.length} lines, full output in ${refId}]\n${head}\n... [omitted] ...\n${tail}`
    }
    const finalText = truncateUtf8(body, Math.max(256, maxBytes))
    return JSON.stringify({ compacted: true, kind, text: finalText, rawBytes, compactedBytes: byteLen(finalText), refId })
  }

  compactJsonPayload(sessionId: string, raw: string, maxBytes: number): string {
    const rawBytes = byteLen(raw)
    if (rawBytes <= maxBytes) {
      return JSON.stringify({ compacted: false, kind: 'raw', text: raw, rawBytes, compactedBytes: rawBytes, refId: null })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return this.compactShellJson(sessionId, raw, maxBytes)
    }
    const refId = this.putRef(sessionId, raw)
    const summary = JSON.stringify(summarizeJsonValue(parsed, 0))
    const meta = `[token-stride json-summary, raw=${rawBytes}B, full output in ${refId}]\n`
    const text = truncateUtf8(`${meta}${summary}`, Math.max(256, maxBytes))
    return JSON.stringify({ compacted: true, kind: 'json-summary', text, rawBytes, compactedBytes: byteLen(text), refId })
  }

  readRefJson(sessionId: string, refId: string, offsetLine: number, limitLines: number, keyword?: string): string {
    const content = this.refs.get(sessionId)?.items.get(refId)
    if (content === undefined) {
      return JSON.stringify({ found: false, text: '', totalLines: 0, returnedLines: 0, nextOffset: null, complete: true })
    }
    let lines = content.split(/\r?\n/)
    if (keyword && keyword.length > 0) {
      const needle = keyword.toLowerCase()
      lines = lines.filter((l) => l.toLowerCase().includes(needle))
    }
    const start = Math.max(0, Math.min(lines.length, Math.max(1, offsetLine) - 1))
    const limit = Math.max(1, Math.min(500, limitLines || 120))
    const slice = lines.slice(start, start + limit)
    const nextIdx = start + slice.length
    const complete = nextIdx >= lines.length
    return JSON.stringify({
      found: true,
      text: slice.map((l, i) => `${start + i + 1} | ${l}`).join('\n'),
      totalLines: lines.length,
      returnedLines: slice.length,
      nextOffset: complete ? null : nextIdx + 1,
      complete,
    })
  }

  dedupReadJson(sessionId: string, key: string, callId: string, content: string, liveCallIds: string[]): string {
    const rawBytes = byteLen(content)
    let bucket = this.dedup.get(sessionId)
    if (!bucket) {
      evictOldest(this.dedup, MAX_SESSIONS)
      bucket = { totalBytes: 0, records: [] }
      this.dedup.set(sessionId, bucket)
    }
    if (liveCallIds.length > 0) {
      const liveSet = new Set(liveCallIds)
      bucket.records = bucket.records.filter((r) => liveSet.has(r.callId))
      bucket.totalBytes = bucket.records.reduce((s, r) => s + byteLen(r.content), 0)
    }

    const contentHash = fnv1aHex(content)
    const prev = [...bucket.records].reverse().find((r) => r.key === key)
    let decision: { kind: 'full' | 'unchanged' | 'diff'; text: string; refCallId: string | null } = {
      kind: 'full',
      text: content,
      refCallId: null,
    }
    if (prev) {
      if (prev.contentHash === contentHash) {
        decision = {
          kind: 'unchanged',
          text: `[token-stride dedup: unchanged since ${prev.callId}; reuse prior read output for ${key}]`,
          refCallId: prev.callId,
        }
      } else {
        const oldLines = prev.content.split(/\r?\n/)
        const newLines = content.split(/\r?\n/)
        const maxLen = Math.max(oldLines.length, newLines.length, 1)
        const changes: string[] = []
        let changedCount = 0
        for (let i = 0; i < maxLen; i++) {
          if (oldLines[i] !== newLines[i]) {
            changedCount++
            if (changes.length < 40) {
              if (oldLines[i] !== undefined) changes.push(`- L${i + 1}: ${oldLines[i]}`)
              if (newLines[i] !== undefined) changes.push(`+ L${i + 1}: ${newLines[i]}`)
            }
          }
        }
        if (changedCount / maxLen < 0.25) {
          decision = {
            kind: 'diff',
            text: `[token-stride dedup diff vs ${prev.callId}, ${changedCount}/${maxLen} lines changed]\n${changes.join('\n')}`,
            refCallId: prev.callId,
          }
        }
      }
    }

    const storedBytes = byteLen(content)
    while (bucket.records.length >= MAX_DEDUP_RECORDS || bucket.totalBytes + storedBytes > MAX_DEDUP_BYTES_PER_SESSION) {
      const removed = bucket.records.shift()
      if (!removed) break
      bucket.totalBytes = Math.max(0, bucket.totalBytes - byteLen(removed.content))
    }
    bucket.records.push({ key, callId, contentHash, content })
    bucket.totalBytes += storedBytes

    const outputBytes = byteLen(decision.text)
    return JSON.stringify({
      ...decision,
      rawBytes,
      outputBytes,
      bytesSaved: Math.max(0, rawBytes - outputBytes),
    })
  }

  routeToolsJson(userMessage: string, availableToolsJson: string, alreadyUnlocked: string[]): string {
    const available = JSON.parse(availableToolsJson) as ToolDescriptor[]
    const lower = userMessage.toLowerCase()
    const hasAny = (words: readonly string[]) => words.some((w) => lower.includes(w))
    const intents: string[] = []
    const targets = new Set<string>(CORE_TOOLS)

    if (hasAny(['edit', 'fix', 'refactor', 'implement', 'write', 'patch', 'create', 'delete', 'rename', '修改', '修复', '实现', '重构', '编写', '新增', '删除', '改一下'])) {
      intents.push('code_write')
      for (const t of WRITE_TOOLS) targets.add(t)
    }
    if (hasAny(['test', 'build', 'cargo', 'npm', 'pnpm', 'vitest', 'pytest', 'git', 'commit', 'push', 'run', 'bench', 'clippy', 'lint', 'loop', 'cnb', 'deploy', '测试', '复测', '验收', '构建', '编译', '运行', '提交', '发布', '脚本', '命令', '部署'])) {
      intents.push('shell_test')
      for (const t of SHELL_TOOLS) targets.add(t)
    }
    if (hasAny(['.pdf', '.docx', '.csv', '.tsv', '.xlsx', 'pdf', 'docx', 'word', 'spreadsheet', '表格', '文档'])) {
      intents.push('docs')
      for (const t of DOC_TOOLS) targets.add(t)
    }
    const wantsWeb = hasAny(['http://', 'https://', 'url', 'search', 'web', 'github', 'cnb', 'api', '搜索', '网页', '接口'])
    if (wantsWeb) intents.push('web')

    for (const desc of available) {
      const nameLower = desc.name.toLowerCase()
      if (wantsWeb && (nameLower.startsWith('web_') || nameLower.startsWith('anysearch') || nameLower.includes('search') || nameLower.includes('fetch'))) {
        targets.add(desc.name)
        continue
      }
      const tokens = nameLower.split(/[_.-]/).filter((tok) => tok.length >= 4 && !ROUTER_STOPWORDS.has(tok))
      if (tokens.some((tok) => lower.includes(tok))) targets.add(desc.name)
    }

    const unlockedSet = new Set(alreadyUnlocked)
    const corePresent = new Set<string>()
    const suffixPresent = new Set<string>()
    const hiddenEntries: [string, string][] = []

    for (const desc of available) {
      if (CORE_TOOLS.has(desc.name)) corePresent.add(desc.name)
      else if (targets.has(desc.name) || unlockedSet.has(desc.name)) suffixPresent.add(desc.name)
      else hiddenEntries.push([desc.name, slimDescription(desc.description, 88)])
    }
    hiddenEntries.sort((a, b) => a[0].localeCompare(b[0]))
    const allowTools = [...[...corePresent].sort(), ...[...suffixPresent].sort()]
    const hiddenTools = hiddenEntries.map(([name]) => name)
    const compactIndex = hiddenEntries.length === 0
      ? ''
      : [
          'Long-tail tools (invoke directly in this turn via stride_dispatch({ name, args })):',
          ...hiddenEntries.map(([name, desc]) => `- ${name}: ${desc}`),
        ].join('\n')
    if (intents.length === 0) intents.push('code_read')
    return JSON.stringify({ intents, allowTools, hiddenTools, compactIndex })
  }

  private scanWorkspaceSync(workspaceRoot: string, forceRefresh: boolean): IndexedFile[] {
    const canonicalRoot = realpathSync(workspaceRoot)
    const cached = this.indexCache.get(canonicalRoot)
    if (!forceRefresh && cached && Date.now() - cached.scannedAt < CACHE_TTL_MS) {
      return cached.files
    }
    const files: IndexedFile[] = []
    const walk = (dir: string) => {
      if (files.length >= MAX_INDEX_FILES) return
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        if (files.length >= MAX_INDEX_FILES) return
        if (SKIP_DIRS.has(entry)) continue
        const full = join(dir, entry)
        try {
          const st = lstatSync(full)
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) {
            walk(full)
          } else if (st.isFile()) {
            const relPath = relative(canonicalRoot, full).replaceAll('\\', '/')
            if (isCredentialPath(relPath) || isCredentialPath(full)) continue
            files.push({ relPath, bytes: st.size, modifiedMs: Math.trunc(st.mtimeMs) })
          }
        } catch {
          // Skip unreadable entries.
        }
      }
    }
    walk(canonicalRoot)
    files.sort((a, b) => a.relPath.localeCompare(b.relPath))
    if (!this.indexCache.has(canonicalRoot)) evictOldest(this.indexCache, MAX_INDEX_ROOTS)
    this.indexCache.set(canonicalRoot, { scannedAt: Date.now(), files })
    return files
  }

  async scanWorkspaceJson(workspaceRoot: string, forceRefresh: boolean): Promise<string> {
    return JSON.stringify(this.scanWorkspaceSync(workspaceRoot, forceRefresh))
  }

  invalidateWorkspaceCache(workspaceRoot: string): void {
    try {
      this.indexCache.delete(realpathSync(workspaceRoot))
    } catch {
      this.indexCache.delete(workspaceRoot)
    }
  }

  async outlineFilesJson(workspaceRoot: string, paths: string[]): Promise<string> {
    const out = paths.slice(0, 20).map((p) => {
      const res = readSafeUtf8(workspaceRoot, p)
      if (!res.ok) return { ok: false, path: p, error: res.error }
      return { ok: true, path: res.relPath, outline: extractOutline(res.relPath, res.content) }
    })
    return JSON.stringify(out)
  }

  async readSymbolsJson(workspaceRoot: string, path: string, symbols: string[]): Promise<string> {
    const res = readSafeUtf8(workspaceRoot, path)
    if (!res.ok) throw new Error(res.error)
    return JSON.stringify(extractSymbols(res.relPath, res.content, symbols))
  }

  async contextPackJson(workspaceRoot: string, query: string, subPath: string | null | undefined, maxTokens: number): Promise<string> {
    const needle = query.toLowerCase()
    const budgetBytes = Math.max(256, Math.min(16384, maxTokens || 2000)) * 4
    const files = this.scanWorkspaceSync(workspaceRoot, false)
    const normalizedSub = subPath ? subPath.replaceAll('\\', '/') : ''
    let scannedBytes = 0
    let totalHits = 0
    const byFile = new Map<string, number[]>()
    for (const f of files) {
      if (normalizedSub && !f.relPath.startsWith(normalizedSub)) continue
      if (f.bytes > MAX_READ_BYTES || scannedBytes + f.bytes > MAX_SEARCH_TOTAL_BYTES) continue
      const res = readSafeUtf8(workspaceRoot, f.relPath)
      if (!res.ok) continue
      scannedBytes += f.bytes
      const lines = res.content.split(/\r?\n/)
      for (let i = 0; i < lines.length && totalHits < 80; i++) {
        if ((lines[i] ?? '').toLowerCase().includes(needle)) {
          totalHits++
          const arr = byFile.get(res.relPath) ?? []
          arr.push(i + 1)
          byFile.set(res.relPath, arr)
        }
      }
      if (totalHits >= 80) break
    }
    const ranked = [...byFile.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).slice(0, 6)
    const packFiles: unknown[] = []
    let usedBytes = 0
    let truncated = false
    for (const [relPath, matchLines] of ranked) {
      if (usedBytes >= budgetBytes) {
        truncated = true
        break
      }
      const res = readSafeUtf8(workspaceRoot, relPath)
      if (!res.ok) continue
      const outline = extractOutline(relPath, res.content)
      const lines = res.content.split(/\r?\n/)
      const snippets = outline.symbols
        .filter((s) => matchLines.some((ln) => ln >= s.startLine && ln <= s.endLine))
        .slice(0, 4)
        .map((s) => {
          const start = Math.max(0, s.startLine - 1)
          const end = Math.min(lines.length, s.endLine, start + 40)
          const code = lines.slice(start, end).map((l, i) => `${start + i + 1} | ${l}`).join('\n')
          return { name: s.name, kind: s.kind, startLine: s.startLine, endLine: end, code }
        })
      const entry = {
        path: relPath,
        revision: outline.revision,
        matchLines,
        outline: outline.symbols.slice(0, 15).map((s) => `L${s.startLine}-${s.endLine}: ${s.kind} ${s.name}`),
        snippets,
      }
      usedBytes += byteLen(JSON.stringify(entry))
      packFiles.push(entry)
    }
    return JSON.stringify({ query, totalHits, files: packFiles, estimatedTokens: Math.ceil(usedBytes / 4), truncated })
  }

  private nearestPaths(workspaceRoot: string, missingPath: string): string[] {
    try {
      const files = this.scanWorkspaceSync(workspaceRoot, false)
      const target = missingPath.replaceAll('\\', '/').toLowerCase()
      return files
        .map((f) => ({ path: f.relPath, dist: levenshtein(f.relPath.toLowerCase(), target) }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 3)
        .map((x) => x.path)
    } catch {
      return []
    }
  }

  async batchReadJson(workspaceRoot: string, requestsJson: string, maxTotalBytes: number): Promise<string> {
    const requests = JSON.parse(requestsJson) as BatchReadRequest[]
    const budget = Math.max(1024, Math.min(256 * 1024, maxTotalBytes || 65536))
    const items: unknown[] = []
    let totalBytes = 0
    let truncated = false
    for (const req of requests.slice(0, 32)) {
      if (totalBytes >= budget) {
        truncated = true
        break
      }
      const res = readSafeUtf8(workspaceRoot, req.path)
      if (!res.ok) {
        const suggestions = res.error.startsWith('NOT_FOUND') ? this.nearestPaths(workspaceRoot, req.path) : []
        items.push({ path: req.path, ok: false, revision: null, content: null, error: res.error, suggestions })
        continue
      }
      const revision = fnv1aHex(res.content)
      let content = ''
      if (req.symbols && req.symbols.length > 0) {
        const symRes = extractSymbols(res.relPath, res.content, req.symbols)
        content = symRes.found.map((f) => `// ${f.kind} ${f.name} (L${f.startLine}-${f.endLine})\n${f.code}`).join('\n')
        if (symRes.missing.length > 0) content += `// missing symbols: ${symRes.missing.join(', ')}\n`
      } else {
        const lines = res.content.split(/\r?\n/)
        const start = Math.max(0, Math.min(lines.length, (req.offsetLine ?? 1) - 1))
        const limit = Math.max(1, Math.min(500, req.limitLines ?? 120))
        content = lines.slice(start, start + limit).map((l, i) => `${start + i + 1} | ${l}`).join('\n')
      }
      totalBytes += byteLen(content)
      items.push({ path: res.relPath, ok: true, revision, content, error: null, suggestions: [] })
    }
    return JSON.stringify({ items, totalBytes, truncated })
  }

  async batchEditJson(workspaceRoot: string, readOnly: boolean, editsJson: string): Promise<string> {
    const fail = (
      errorCode: string,
      errorMessage: string,
      retryable: boolean,
      recoveryHint: string | null = null,
      suggestions: string[] = [],
      receipts: { path: string; revisionBefore: string; revisionAfter: string; bytesDelta: number }[] = [],
    ) =>
      JSON.stringify({
        ok: false,
        effectState: receipts.length > 0 ? 'partial' : 'none',
        appliedFiles: receipts.length,
        receipts,
        errorCode,
        errorMessage,
        retryable,
        recoveryHint,
        suggestions,
      })

    if (readOnly) {
      return fail('POLICY_DENIED', 'Session sandbox policy is read-only; batch_edit refused with zero writes.', false)
    }
    const edits = JSON.parse(editsJson) as BatchEditOp[]
    if (!Array.isArray(edits) || edits.length === 0) return fail('INVALID_ARGUMENT', 'edits array cannot be empty.', false)
    if (edits.length > 64) return fail('INVALID_ARGUMENT', 'Maximum 64 edits per batch_edit call.', false)

    const staged = new Map<string, { fullPath: string; relPath: string; originalRev: string; originalLen: number; workingText: string }>()
    for (const op of edits) {
      if (!op.oldText) return fail('INVALID_ARGUMENT', `oldText cannot be empty for ${op.path}`, false)
      const resolved = resolveSafePath(workspaceRoot, op.path)
      if (!resolved.ok) {
        const suggestions = resolved.error.startsWith('NOT_FOUND') ? this.nearestPaths(workspaceRoot, op.path) : []
        return fail('PATH_ERROR', resolved.error, suggestions.length > 0, null, suggestions)
      }
      let entry = staged.get(resolved.relPath)
      if (!entry) {
        let content: string
        try {
          content = readFileSync(resolved.fullPath, 'utf8')
        } catch (err) {
          return fail('IO_ERROR', `Failed reading ${resolved.relPath}: ${err instanceof Error ? err.message : String(err)}`, false)
        }
        entry = {
          fullPath: resolved.fullPath,
          relPath: resolved.relPath,
          originalRev: fnv1aHex(content),
          originalLen: byteLen(content),
          workingText: content,
        }
        staged.set(resolved.relPath, entry)
      }
      if (op.expectedRevision && op.expectedRevision !== entry.originalRev) {
        return fail(
          'REVISION_CONFLICT',
          `${entry.relPath} changed (expected ${op.expectedRevision}, current ${entry.originalRev}). Zero writes applied.`,
          true,
          `Re-read ${entry.relPath} or resubmit with expectedRevision="${entry.originalRev}".`,
        )
      }
      const firstIdx = entry.workingText.indexOf(op.oldText)
      if (firstIdx < 0) {
        return fail('MATCH_NOT_FOUND', `oldText not found in ${entry.relPath}. Zero writes applied.`, true)
      }
      const secondIdx = entry.workingText.indexOf(op.oldText, firstIdx + Math.max(1, op.oldText.length))
      if (secondIdx >= 0) {
        return fail('AMBIGUOUS_MATCH', `oldText matched multiple locations in ${entry.relPath}. Zero writes applied.`, true)
      }
      entry.workingText =
        entry.workingText.slice(0, firstIdx) + op.newText + entry.workingText.slice(firstIdx + op.oldText.length)
    }

    const receipts: { path: string; revisionBefore: string; revisionAfter: string; bytesDelta: number }[] = []
    for (const entry of staged.values()) {
      try {
        if (lstatSync(entry.fullPath).isSymbolicLink()) {
          if (receipts.length > 0) this.invalidateWorkspaceCache(workspaceRoot)
          return fail('POLICY_DENIED', `Target ${entry.relPath} became a symlink before commit; aborted.`, false, null, [], receipts)
        }
      } catch {
        // Proceed to write check below.
      }
      const tmpPath = join(dirname(entry.fullPath), `.stride-tmp-${process.pid}-${fnv1aHex(entry.relPath)}.tmp`)
      try {
        writeFileSync(tmpPath, entry.workingText, 'utf8')
        renameSync(tmpPath, entry.fullPath)
      } catch (err) {
        rmSync(tmpPath, { force: true })
        if (receipts.length > 0) this.invalidateWorkspaceCache(workspaceRoot)
        return fail('WRITE_FAILED', `Failed committing ${entry.relPath}: ${err instanceof Error ? err.message : String(err)}`, false, null, [], receipts)
      }
      receipts.push({
        path: entry.relPath,
        revisionBefore: entry.originalRev,
        revisionAfter: fnv1aHex(entry.workingText),
        bytesDelta: byteLen(entry.workingText) - entry.originalLen,
      })
    }

    this.invalidateWorkspaceCache(workspaceRoot)
    return JSON.stringify({
      ok: true,
      effectState: 'committed',
      appliedFiles: receipts.length,
      receipts,
      errorCode: null,
      errorMessage: null,
      retryable: false,
      recoveryHint: null,
      suggestions: [],
    })
  }

  disposeSession(sessionId: string): void {
    this.telemetry.delete(sessionId)
    this.refs.delete(sessionId)
    this.dedup.delete(sessionId)
  }

  dispose(): void {
    this.disposed = true
    this.telemetry.clear()
    this.refs.clear()
    this.dedup.clear()
    this.indexCache.clear()
  }
}
