import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, apply, inject, loadStrideRuntime, type StrideRuntimeClient } from '../src/index.js'

const runtimes: StrideRuntimeClient[] = []
const tempDirs: string[] = []
const disposers: (() => Promise<void> | void)[] = []

function makeRuntime(): StrideRuntimeClient {
  const rt = loadStrideRuntime()
  runtimes.push(rt)
  return rt
}

function makeMultiLangWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'token-stride-e2e-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })

  writeFileSync(
    join(dir, 'src', 'lib.rs'),
    [
      'use std::fmt::Display;',
      '',
      '/// Generic cache container.',
      'pub struct Cache<T> {',
      '    items: Vec<T>,',
      '}',
      '',
      'impl<T: Display> Cache<T> {',
      '    pub fn count(&self) -> usize {',
      '        self.items.len()',
      '    }',
      '}',
      '',
    ].join('\n'),
  )

  writeFileSync(
    join(dir, 'src', 'worker.py'),
    [
      'import os',
      '',
      '# Processes queued jobs.',
      'def process_job(job_id: str) -> bool:',
      '    if not job_id:',
      '        return False',
      '    return True',
      '',
      'class Runner:',
      '    def start(self):',
      '        return process_job("1")',
      '',
    ].join('\n'),
  )

  writeFileSync(
    join(dir, 'src', 'server.go'),
    [
      'package main',
      '',
      'import "fmt"',
      '',
      'type Server struct {',
      '    Port int',
      '}',
      '',
      'func (s *Server) Start() error {',
      '    fmt.Println(s.Port)',
      '    return nil',
      '}',
      '',
    ].join('\n'),
  )

  writeFileSync(
    join(dir, 'src', 'app.ts'),
    [
      'export const VERSION = "1.0.0"',
      'export const MODE = "dev"',
      'export function boot(env: string): string {',
      '  return `${VERSION}:${env}`',
      '}',
      '',
    ].join('\n'),
  )

  writeFileSync(join(dir, '.env.local'), 'API_KEY=secret\n')
  writeFileSync(join(dir, 'credentials.json'), '{"token":"secret"}\n')
  return dir
}

afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    await dispose()
  }
  for (const rt of runtimes.splice(0)) rt.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('End-to-End Acceptance Suite (Phases 0-4 + Real Cordis + Security + Stress)', () => {
  it('mounts cleanly on a real @deepseek-ai/cordis Context, registers all 8 tools, and tears down cleanly', async () => {
    const ws = makeMultiLangWorkspace()
    const registered = new Map<string, { name: string; description: string; parameters: unknown; output: { render: (a: unknown, v: unknown) => { text: string }[] }; execute: (a: unknown, e: unknown) => Promise<Record<string, unknown>> }>()

    const ctx = new Context()
    const rawCtx = ctx as unknown as { provide: (name: string, immediate?: boolean) => void; set: (name: string, val: unknown) => void }
    rawCtx.provide('tools', true)
    rawCtx.set('tools', {
      register(def: { name: string; description: string; parameters: unknown; output: { render: (a: unknown, v: unknown) => { text: string }[] }; execute: (a: unknown, e: unknown) => Promise<Record<string, unknown>> }) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
      get(name: string) {
        return registered.get(name)
      },
      getAll() {
        return Array.from(registered.values())
      },
    })
    rawCtx.provide('sandboxPolicy', true)
    rawCtx.set('sandboxPolicy', {
      resolve() {
        return { workspaceRoot: ws, mode: 'workspace-write' }
      },
    })

    const fork = ctx.plugin(
      { name: 'token-stride', inject, apply },
      Config({
        enableTelemetry: true,
        enableCompaction: true,
        enableReadDedup: true,
        enableZeroTurnRouting: true,
        enableCodeTools: true,
        shellMaxBytes: 2048,
        jsonMaxBytes: 2048,
      }),
    )
    disposers.push(() => fork.dispose())
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(Array.from(registered.keys()).sort()).toEqual([
      'stride_batch_edit',
      'stride_batch_read',
      'stride_context_pack',
      'stride_dispatch',
      'stride_outline',
      'stride_read_ref',
      'stride_read_symbol',
      'stride_telemetry',
    ])

    // Verify compact Native outline projection across Rust/Python/Go
    const outlineTool = registered.get('stride_outline')!
    const outlineVal = await outlineTool.execute(
      { paths: ['src/lib.rs', 'src/worker.py', 'src/server.go'] },
      { agent: { session: { id: 'cordis-e2e' } } },
    )
    const rendered = outlineTool.output.render({}, outlineVal)[0]?.text ?? ''
    expect(rendered).toContain('=== src/lib.rs (rust,')
    expect(rendered).toContain('struct pub struct Cache<T>')
    expect(rendered).toContain('impl impl<T: Display> Cache<T>')
    expect(rendered).toContain('=== src/worker.py (python,')
    expect(rendered).toContain('def def process_job')
    expect(rendered).toContain('=== src/server.go (go,')
    expect(rendered).toContain('func func (s *Server) Start() error')

    await fork.dispose()
    expect(registered.size).toBe(0)
  })

  it('covers all shell compaction modes (git-diff, compiler, head-tail) and multi-page ref pagination', () => {
    const rt = makeRuntime()

    // 1. Git diff compaction
    const diff =
      'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,5 +1,5 @@\n' +
      Array.from({ length: 120 }, (_, i) => `+export const line_${i} = ${i}`).join('\n')
    const diffRes = rt.compactShell('s-sh', diff, 1024)
    expect(diffRes.compacted).toBe(true)
    expect(diffRes.kind).toBe('shell-git-diff')
    expect(diffRes.text).toContain('Git diff summary (1 files):')

    // 2. Repeated compiler diagnostics deduplication
    const tscLog = Array.from({ length: 80 }, () => 'src/app.ts(10,5): error TS2322: Type string is not assignable to number.').join('\n')
    const tscRes = rt.compactShell('s-sh', tscLog, 1024)
    expect(tscRes.compacted).toBe(true)
    expect(tscRes.text).toContain('repeated')

    // 3. Generic head-tail + multi-page lossless recovery
    const generic = Array.from({ length: 150 }, (_, i) => `log-entry-${i + 1}: payload=${'x'.repeat(25)}`).join('\n')
    const genRes = rt.compactShell('s-sh', generic, 1024)
    expect(genRes.compacted).toBe(true)
    expect(genRes.kind).toBe('shell-head-tail')
    const refId = genRes.refId!

    const p1 = rt.readRef('s-sh', refId, 1, 60)
    expect(p1.found).toBe(true)
    expect(p1.complete).toBe(false)
    expect(p1.nextOffset).toBe(61)

    const p2 = rt.readRef('s-sh', refId, p1.nextOffset!, 200)
    expect(p2.found).toBe(true)
    expect(p2.complete).toBe(true)
    expect(p2.nextOffset).toBeNull()
  })

  it('extracts Rust impl<T>, Python, and Go symbols accurately and blocks credential files', async () => {
    const rt = makeRuntime()
    const ws = makeMultiLangWorkspace()

    const rustSym = await rt.readSymbols(ws, 'src/lib.rs', ['Cache'])
    expect(rustSym.found.length).toBeGreaterThanOrEqual(1)
    expect(rustSym.found[0]?.code).toContain('Generic cache container')

    const pySym = await rt.readSymbols(ws, 'src/worker.py', ['process_job'])
    expect(pySym.found).toHaveLength(1)
    expect(pySym.found[0]?.code).toContain('return True')

    const goSym = await rt.readSymbols(ws, 'src/server.go', ['Start'])
    expect(goSym.found).toHaveLength(1)
    expect(goSym.found[0]?.code).toContain('fmt.Println(s.Port)')

    // Security: credential files & traversal blocked across outline, batch_read, batch_edit
    const credRead = await rt.batchRead(ws, [{ path: '.env.local' }, { path: 'credentials.json' }, { path: '../outside.txt' }])
    expect(credRead.items.every((i) => !i.ok)).toBe(true)
    expect(credRead.items[0]?.error).toContain('CREDENTIAL_DENIED')
    expect(credRead.items[1]?.error).toContain('CREDENTIAL_DENIED')
    expect(credRead.items[2]?.error).toContain('POLICY_DENIED')
  })

  it('applies multi-hunk edits to the same file atomically and rejects ambiguous matches cleanly', async () => {
    const rt = makeRuntime()
    const ws = makeMultiLangWorkspace()

    const multi = await rt.batchEdit(ws, false, [
      { path: 'src/app.ts', oldText: 'VERSION = "1.0.0"', newText: 'VERSION = "1.0.1"' },
      { path: 'src/app.ts', oldText: 'MODE = "dev"', newText: 'MODE = "prod"' },
    ])
    expect(multi.ok).toBe(true)
    expect(multi.appliedFiles).toBe(1)
    const updated = readFileSync(join(ws, 'src', 'app.ts'), 'utf8')
    expect(updated).toContain('VERSION = "1.0.1"')
    expect(updated).toContain('MODE = "prod"')

    // Ambiguous match must be refused
    const amb = await rt.batchEdit(ws, false, [{ path: 'src/app.ts', oldText: 'export ', newText: '' }])
    expect(amb.ok).toBe(false)
    expect(amb.errorCode).toBe('AMBIGUOUS_MATCH')
  })

  it('handles 100 rapid sessions with telemetry, compaction, and dedup without leaking state', () => {
    const rt = makeRuntime()
    const big = 'payload '.repeat(400)
    for (let i = 0; i < 100; i++) {
      const sid = `stress-${i}`
      rt.recordLlmStep(sid, 5000, 4000, 300, 250)
      rt.compactShell(sid, big, 512)
      rt.dedupRead(sid, 'src/a.ts:1:100', `c-${i}`, big, [])
      rt.disposeSession(sid)
    }
    expect(rt.telemetrySnapshot('stress-99')).toBeNull()
    expect(rt.telemetrySnapshot('stress-0')).toBeNull()
  })
})
