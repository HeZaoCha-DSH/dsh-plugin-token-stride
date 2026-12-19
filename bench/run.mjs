#!/usr/bin/env node
/**
 * Reproducible benchmark suite for Phase 0-1 (compaction, JSON summary, read-dedup, telemetry).
 */
import { performance } from 'node:perf_hooks'
import { loadStrideRuntime } from '../lib/index.js'

const rt = loadStrideRuntime()
const sessionId = 'bench-session'
const results = []

function benchCase(name, fn) {
  const t0 = performance.now()
  const stats = fn()
  const ms = Number((performance.now() - t0).toFixed(3))
  results.push({ name, ms, ...stats })
}

// 1. Noisy cargo/vitest test failure log
const testLog = [
  ...Array.from({ length: 240 }, (_, i) => `\x1b[32mtest\x1b[0m suite::case_${i} ... ok`),
  '\x1b[31mtest\x1b[0m suite::auth_token_refresh ... FAILED',
  'assertion `left == right` failed\n  left: 401\n right: 200',
  'test result: FAILED. 240 passed; 1 failed; 0 ignored;',
].join('\n')

benchCase('shell-test-log-compaction', () => {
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

benchCase('mcp-json-summary', () => {
  const res = rt.compactJson(sessionId, mcpPayload, 2048)
  return { rawBytes: res.rawBytes, outBytes: res.compactedBytes, savedPct: Number((((res.rawBytes - res.compactedBytes) / res.rawBytes) * 100).toFixed(1)) }
})

// 3. Repeated file read + small edit diff
const fileText = Array.from({ length: 150 }, (_, i) => `export function fn_${i}(x: number): number { return x + ${i} }`).join('\n')
benchCase('read-dedup-unchanged', () => {
  rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-1', fileText, [])
  const d = rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-2', fileText, ['call-1'])
  return { rawBytes: d.rawBytes, outBytes: d.outputBytes, savedPct: Number(((d.bytesSaved / d.rawBytes) * 100).toFixed(1)) }
})

benchCase('read-dedup-small-edit-diff', () => {
  const edited = fileText.replace('return x + 75', 'return x * 2 + 75')
  const d = rt.dedupRead(sessionId, 'src/service.ts:1:150', 'call-3', edited, ['call-1'])
  return { rawBytes: d.rawBytes, outBytes: d.outputBytes, savedPct: Number(((d.bytesSaved / d.rawBytes) * 100).toFixed(1)) }
})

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
