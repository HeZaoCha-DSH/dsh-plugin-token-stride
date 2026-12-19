import { afterEach, describe, expect, it } from 'vitest'
import { Config, applyWithRuntime, loadStrideRuntime, type StrideRuntimeClient } from '../src/index.js'

const runtimes: StrideRuntimeClient[] = []

function makeRuntime(): StrideRuntimeClient {
  const rt = loadStrideRuntime()
  runtimes.push(rt)
  return rt
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.dispose()
})

describe('Phase 0 & Phase 1: Native N-API Runtime & Cordis Shell', () => {
  it('compacts noisy shell test output and recovers lines losslessly via refId', () => {
    const rt = makeRuntime()
    const log = [
      ...Array.from({ length: 120 }, (_, i) => `\x1b[32mtest\x1b[0m mod::ok_${i} ... ok`),
      'test mod::broken ... FAILED',
      'test result: FAILED. 120 passed; 1 failed;',
    ].join('\n')

    const res = rt.compactShell('s1', log, 1024)
    expect(res.compacted).toBe(true)
    expect(res.kind).toBe('shell-test')
    expect(res.text).toContain('folded 120 passed test lines')
    expect(res.text).toContain('mod::broken ... FAILED')
    expect(res.refId).toBeTruthy()

    const page = rt.readRef('s1', res.refId!, 1, 10, 'broken')
    expect(page.found).toBe(true)
    expect(page.returnedLines).toBe(1)
    expect(page.text).toContain('mod::broken')
  })

  it('summarizes large MCP JSON payloads and rejects missing ref lookups cleanly', () => {
    const rt = makeRuntime()
    const raw = JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ id: i, body: 'abc'.repeat(60), empty: null })))
    const res = rt.compactJson('s1', raw, 1024)
    expect(res.compacted).toBe(true)
    expect(res.compactedBytes).toBeLessThan(res.rawBytes / 3)
    expect(res.refId).toBeTruthy()

    const missing = rt.readRef('s1', 'ref:out-999', 1, 10)
    expect(missing.found).toBe(false)
  })

  it('deduplicates unchanged reads, emits incremental diffs on small edits, and invalidates after compaction', () => {
    const rt = makeRuntime()
    const base = Array.from({ length: 50 }, (_, i) => `const v${i} = ${i};`).join('\n')

    const d1 = rt.dedupRead('s1', 'src/a.ts:1:50', 'c1', base, [])
    expect(d1.kind).toBe('full')

    const d2 = rt.dedupRead('s1', 'src/a.ts:1:50', 'c2', base, ['c1'])
    expect(d2.kind).toBe('unchanged')
    expect(d2.bytesSaved).toBeGreaterThan(500)

    const edited = base.replace('const v25 = 25;', 'const v25 = 2500;')
    const d3 = rt.dedupRead('s1', 'src/a.ts:1:50', 'c3', edited, ['c1'])
    expect(d3.kind).toBe('diff')
    expect(d3.text).toContain('+ 26 | const v25 = 2500;')

    // After compaction evicts c1 & c3 from live context, must return full text
    const d4 = rt.dedupRead('s1', 'src/a.ts:1:50', 'c4', edited, ['c99'])
    expect(d4.kind).toBe('full')
  })

  it('wires Cordis hooks, compacts tool outputs, tracks telemetry, and disposes cleanly', async () => {
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const registeredTools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
    const effects: (() => void)[] = []

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }) {
              registeredTools.set(def.name, def)
              return () => registeredTools.delete(def.name)
            },
          }
        }
        return undefined
      },
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
        return () => {
          const idx = list.indexOf(fn)
          if (idx >= 0) list.splice(idx, 1)
        }
      },
      effect(fn: () => () => void) {
        effects.push(fn())
      },
    }

    const rt = makeRuntime()
    applyWithRuntime(
      fakeCtx as never,
      Config({
        enableTelemetry: true,
        enableCompaction: true,
        enableReadDedup: true,
        enableZeroTurnRouting: false,
        enableCodeTools: false,
        shellMaxBytes: 4096,
        jsonMaxBytes: 4096,
      }),
      { runtime: rt },
    )
    expect(registeredTools.has('stride_read_ref')).toBe(true)
    expect(registeredTools.has('stride_telemetry')).toBe(true)

    // Simulate tools/result on ops_bash
    const noisyLog = Array.from({ length: 300 }, (_, i) => `test suite::case_${i} ... ok`).join('\n') + '\ntest result: ok.'
    const toolResult = { content: [{ type: 'text', text: noisyLog }], isError: false }
    for (const h of handlers.get('tools/result') ?? []) {
      h({ name: 'ops_bash', callId: 'call-sh-1', agent: { session: { id: 'sess-1' } } }, toolResult)
    }
    expect(toolResult.content[0]!.text).toContain('token-stride compacted')

    const summary = (await registeredTools.get('stride_telemetry')!.execute({}, { agent: { session: { id: 'sess-1' } } })) as {
      bytesSaved: number
      totalToolCalls: number
    }
    expect(summary.totalToolCalls).toBe(1)
    expect(summary.bytesSaved).toBeGreaterThan(1000)

    // Teardown releases everything
    for (const cleanup of effects) cleanup()
    expect(registeredTools.size).toBe(0)
    expect(rt.telemetrySnapshot('sess-1')).toBeNull()
  })
})
