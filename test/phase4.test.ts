import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, applyWithRuntime, loadStrideRuntime, type StrideRuntimeClient } from '../src/index.js'

const runtimes: StrideRuntimeClient[] = []
const tempDirs: string[] = []

function makeRuntime(): StrideRuntimeClient {
  const rt = loadStrideRuntime()
  runtimes.push(rt)
  return rt
}

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'token-stride-p4-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'billing.ts'),
    'export function computeTotal(price: number): number {\n  return price * 1.1\n}\n',
  )
  writeFileSync(
    join(dir, 'src', 'invoice.ts'),
    'export const TAX_RATE = 0.1\nexport const CURRENCY = "USD"\n',
  )
  return dir
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Phase 4: Declarative Batch Read/Edit & Self-Healing Recovery', () => {
  it('reads multiple files in one call and suggests nearest paths on typos', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()

    const res = await rt.batchRead(ws, [
      { path: 'src/billing.ts', symbols: ['computeTotal'] },
      { path: 'src/billng.ts' }, // typo
    ])
    expect(res.items).toHaveLength(2)
    expect(res.items[0]?.ok).toBe(true)
    expect(res.items[0]?.content).toContain('computeTotal')
    expect(res.items[1]?.ok).toBe(false)
    expect(res.items[1]?.suggestions).toContain('src/billing.ts')
  })

  it('enforces read-only policy, atomic preflight zero-dirty-write, CAS revision, and self-healing mismatch hints', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()

    // 1. Read-only policy must refuse immediately
    const ro = await rt.batchEdit(ws, true, [
      { path: 'src/invoice.ts', oldText: 'TAX_RATE = 0.1', newText: 'TAX_RATE = 0.2' },
    ])
    expect(ro.ok).toBe(false)
    expect(ro.errorCode).toBe('POLICY_DENIED')
    expect(ro.retryable).toBe(false)

    // 2. Partial mismatch must leave earlier file completely untouched and return closest snippet
    const bad = await rt.batchEdit(ws, false, [
      { path: 'src/invoice.ts', oldText: 'TAX_RATE = 0.1', newText: 'TAX_RATE = 0.2' },
      { path: 'src/billing.ts', oldText: 'return price * 9.9', newText: 'return price * 1.2' },
    ])
    expect(bad.ok).toBe(false)
    expect(bad.errorCode).toBe('MATCH_NOT_FOUND')
    expect(bad.recoveryHint).toContain('return price * 1.1')
    expect(readFileSync(join(ws, 'src', 'invoice.ts'), 'utf8')).toContain('TAX_RATE = 0.1')

    // 3. Stale expectedRevision rejected cleanly
    const stale = await rt.batchEdit(ws, false, [
      { path: 'src/invoice.ts', oldText: 'TAX_RATE = 0.1', newText: 'TAX_RATE = 0.2', expectedRevision: 'deadbeef00000000' },
    ])
    expect(stale.ok).toBe(false)
    expect(stale.errorCode).toBe('REVISION_CONFLICT')

    // 4. Valid atomic multi-file edit succeeds in one call
    const ok = await rt.batchEdit(ws, false, [
      { path: 'src/invoice.ts', oldText: 'TAX_RATE = 0.1', newText: 'TAX_RATE = 0.15' },
      { path: 'src/billing.ts', oldText: 'return price * 1.1', newText: 'return price * 1.15' },
    ])
    expect(ok.ok).toBe(true)
    expect(ok.appliedFiles).toBe(2)
    expect(readFileSync(join(ws, 'src', 'invoice.ts'), 'utf8')).toContain('TAX_RATE = 0.15')
    expect(readFileSync(join(ws, 'src', 'billing.ts'), 'utf8')).toContain('return price * 1.15')
  })

  it('respects DSH sandboxPolicy read-only mode through Cordis stride_batch_edit tool', async () => {
    const ws = makeWorkspace()
    const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }>()
    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }) {
              tools.set(def.name, def)
              return () => tools.delete(def.name)
            },
          }
        }
        if (service === 'sandboxPolicy') {
          return {
            resolve() {
              return { workspaceRoot: ws, mode: 'read-only' }
            },
          }
        }
        return undefined
      },
      on() {
        return () => {}
      },
      effect() {},
    }

    const rt = makeRuntime()
    applyWithRuntime(
      fakeCtx as never,
      Config({
        enableTelemetry: true,
        enableCompaction: true,
        enableReadDedup: true,
        enableZeroTurnRouting: true,
        enableCodeTools: true,
        shellMaxBytes: 4096,
        jsonMaxBytes: 4096,
      }),
      { runtime: rt },
    )

    const res = await tools.get('stride_batch_edit')!.execute(
      { edits: [{ path: 'src/invoice.ts', oldText: 'TAX_RATE = 0.1', newText: 'TAX_RATE = 0.2' }] },
      { agent: { session: { id: 's-ro' } } },
    )
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('POLICY_DENIED')
  })
})
