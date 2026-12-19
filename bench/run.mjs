#!/usr/bin/env node
/**
 * Reproducible benchmark suite for dsh-token-stride (Phases 0-4).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadStrideRuntime } from '../lib/index.js'

const rt = loadStrideRuntime()
const sessionId = 'bench-session'
const results = []

async function benchCase(name, fn) {
  const t0 = performance.now()
  const stats = await fn()
  const ms = Number((performance.now() - t0).toFixed(3))
  results.push({ name, ms, ...stats })
}

// 1. Shell test failure log compaction
const testLog = [
  ...Array.from({ length: 240 }, (_, i) => `\x1b[32mtest\x1b[0m suite::case_${i} ... ok`),
  '\x1b[31mtest\x1b[0m suite::auth_token_refresh ... FAILED',
  'assertion `left == right` failed\n  left: 401\n right: 200',
  'test result: FAILED. 240 passed; 1 failed; 0 ignored;',
].join('\n')

benchCase('phase1-shell-test-compaction', () => {
  const res = rt.compactShell(sessionId, testLog, 2048)
  return { rawBytes: res.rawBytes, outBytes: res.compactedBytes, savedPct: Number((((res.rawBytes - res.compactedBytes) / res.rawBytes) * 100).toFixed(1)) }
})

// 2. Large MCP JSON payload
const mcpPayload = JSON.stringify(
  Array.from({ length: 120 }, (_, i) => ({
    id: `issue-${i}`,
    title: `Task ${i}`,
    description: 'Detailed payload text '.repeat(15),
    metadata: { author: 'bot', tags: ['a', 'b', 'c'], empty: '', extra: null },
  })),
)

benchCase('phase1-mcp-json-summary', () => {
  const res = rt.compactJson(sessionId, mcpPayload, 2048)
  return { rawBytes: res.rawBytes, outBytes: res.compactedBytes, savedPct: Number((((res.rawBytes - res.compactedBytes) / res.rawBytes) * 100).toFixed(1)) }
})

// 3. Cross-tool Read-Dedup (unchanged + incremental diff)
const fileText = Array.from({ length: 150 }, (_, i) => `export function fn_${i}(x: number): number { return x + ${i} }`).join('\n')
benchCase('phase1-read-dedup-unchanged', () => {
  rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-1', fileText, [])
  const d = rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-2', fileText, ['call-1'])
  return { rawBytes: d.rawBytes, outBytes: d.outputBytes, savedPct: Number(((d.bytesSaved / d.rawBytes) * 100).toFixed(1)) }
})

benchCase('phase1-read-dedup-small-edit-diff', () => {
  const edited = fileText.replace('return x + 75', 'return x * 2 + 75')
  const d = rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-3', edited, ['call-1'])
  return { rawBytes: d.rawBytes, outBytes: d.outputBytes, savedPct: Number(((d.bytesSaved / d.rawBytes) * 100).toFixed(1)) }
})

// 4. Phase 2: Zero-turn routing over 60 MCP tools
const manyTools = [
  { name: 'read', description: 'Read a file from workspace' },
  { name: 'ops_bash', description: 'Run shell command' },
  ...Array.from({ length: 58 }, (_, i) => ({
    name: `mcp_srv${i % 6}_action_${i}`,
    description: `Execute remote MCP operation #${i} with full schema metadata and parameters.`,
  })),
]
benchCase('phase2-zero-turn-routing-60-tools', () => {
  // Simulate ~600B average JSON Schema per tool when exposed vs compact 1-line index
  const rawBytes = manyTools.length * 600
  const plan = rt.routeTools('帮我跑一下 cargo test', manyTools, [])
  const outBytes = plan.allowTools.length * 600 + Buffer.byteLength(plan.compactIndex, 'utf8')
  return { rawBytes, outBytes, savedPct: Number((((rawBytes - outBytes) / rawBytes) * 100).toFixed(1)) }
})

// 5. Phase 3: AST outline vs reading full 300-line TS file
const tmpWs = mkdtempSync(join(tmpdir(), 'token-stride-bench-'))
try {
  mkdirSync(join(tmpWs, 'src'), { recursive: true })
  const bigTs = Array.from({ length: 40 }, (_, i) =>
    `export function handler_${i}(input: string): string {\n  const a = input.trim()\n  const b = a.toUpperCase()\n  const c = b + "_${i}"\n  return c\n}\n`,
  ).join('\n')
  writeFileSync(join(tmpWs, 'src', 'handlers.ts'), bigTs)

  await benchCase('phase3-ast-outline-vs-full-read', async () => {
    const rawBytes = Buffer.byteLength(bigTs, 'utf8')
    const outlines = await rt.outlineFiles(tmpWs, ['src/handlers.ts'])
    const compactText = outlines
      .flatMap((it) =>
        it.ok && it.outline
          ? [
              `=== ${it.outline.path} (${it.outline.language}, ${it.outline.lineCount}L, rev=${it.outline.revision}) ===`,
              ...it.outline.symbols.map((s) => `L${s.startLine}-${s.endLine} ${s.kind} ${s.signature}`),
            ]
          : [],
      )
      .join('\n')
    const outBytes = Buffer.byteLength(compactText, 'utf8')
    return { rawBytes, outBytes, savedPct: Number((((rawBytes - outBytes) / rawBytes) * 100).toFixed(1)) }
  })
} finally {
  rmSync(tmpWs, { recursive: true, force: true })
}

rt.disposeSession(sessionId)
rt.dispose()

const totalRaw = results.reduce((s, r) => s + r.rawBytes, 0)
const totalOut = results.reduce((s, r) => s + r.outBytes, 0)
const overallSavedPct = Number((((totalRaw - totalOut) / totalRaw) * 100).toFixed(1))

console.log(JSON.stringify({ overallSavedPct, totalRaw, totalOut, cases: results }, null, 2))
if (overallSavedPct < 60) {
  console.error(`Benchmark gate failed: expected >= 60% byte savings, got ${overallSavedPct}%`)
  process.exit(1)
}
