/**
 * Deep end-to-end integration test against REAL `@deepseek-ai/cordis` and DSH `0.3.0-rc.4` services
 * (`ToolsService`, `NativeToolRegistry`, `SystemPrompt`, `createScope`), plus libuv `AsyncTask`
 * event-loop non-blocking verification.
 */
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, describe, expect, it } from 'vitest'
import * as TokenStride from '../src/index.js'

interface CreateScopeFn {
  (ctx: Context, key: object): { ctx: Context; dispose: () => Promise<void> }
}

async function loadCreateScope(): Promise<CreateScopeFn> {
  const req = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
  const mod = (await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-scope')).href)) as {
    createScope: CreateScopeFn
  }
  return mod.createScope
}

function makeDummyTool(name: string, description: string) {
  return defineTool({
    name,
    description,
    parameters: { query: { type: 'string', description: 'Optional query' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: () => [{ type: 'text', text: `${name}:ok` }],
    },
    execute: async () => ({ ok: true, tool: name }),
  })
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Real DSH 0.3.0-rc.4 Host Integration & AsyncTask Non-Blocking Proof', () => {
  it('mounts on real ToolsService + SystemPrompt + createScope, routes zero-turn, executes async tools, and tears down cleanly', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'token-stride-real-dsh-'))
    tempDirs.push(ws)
    mkdirSync(join(ws, 'src'), { recursive: true })
    for (let i = 0; i < 40; i++) {
      writeFileSync(
        join(ws, 'src', `mod_${i}.ts`),
        `export function handler_${i}(input: string): string {\n  return "val_${i}:" + input\n}\n`,
      )
    }

    const createScope = await loadCreateScope()
    const root = new Context()
    const rawRoot = root as unknown as { provide: (n: string, i?: boolean) => void; set: (n: string, v: unknown) => void }
    rawRoot.provide('sessionProjections', true)
    rawRoot.set('sessionProjections', {
      register: async () => ({ stateOf: () => undefined }),
    })
    root.plugin(SystemPrompt)
    root.plugin(ToolsService)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for DSH tools + systemPrompt services')), 5000)
      root.inject(['tools', 'systemPrompt'], () => {
        clearTimeout(timer)
        resolve()
      })
    })

    root.tools.setRoot(new NativeToolRegistry())
    root.tools.register(makeDummyTool('read', 'Read workspace file'))
    root.tools.register(makeDummyTool('ops_bash', 'Run shell command'))
    root.tools.register(makeDummyTool('jira_create_issue', 'Create Jira issue'))
    root.tools.register(makeDummyTool('linear_list_cycles', 'List Linear sprint cycles'))
    root.tools.register(makeDummyTool('exit_plan_mode', 'Exit plan mode'))

    let policyMode = 'workspace-write'
    rawRoot.provide('sandboxPolicy', true)
    rawRoot.set('sandboxPolicy', {
      resolve: () => ({ workspaceRoot: ws, mode: policyMode }),
    })

    const pluginFiber = root.plugin(
      TokenStride,
      TokenStride.Config({
        enableTelemetry: true,
        enableCompaction: true,
        enableReadDedup: true,
        enableZeroTurnRouting: true,
        enableCodeTools: true,
        shellMaxBytes: 2048,
        jsonMaxBytes: 2048,
      }),
    )
    const deadline = Date.now() + 3000
    while (!root.tools.getAll().some((t) => t.name === 'stride_dispatch') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    // 1. All 8 stride_* tools registered cleanly in real DSH ToolsService
    const allNames = root.tools.getAll().map((t) => t.name)
    for (const expected of [
      'stride_batch_edit',
      'stride_batch_read',
      'stride_context_pack',
      'stride_dispatch',
      'stride_outline',
      'stride_read_ref',
      'stride_read_symbol',
      'stride_telemetry',
    ]) {
      expect(allNames).toContain(expected)
    }

    // 2. Real scoped agent + zero-turn routing hides long-tail tools but keeps control-plane tools
    const session = { id: 'real-dsh-s1' }
    const identity = { id: session.id }
    const scopeHandle = createScope(root, identity)
    const agent = Object.assign(identity, { session, ctx: scopeHandle.ctx }) as unknown as Agent

    ;(root as unknown as { emit: (ev: string, payload: unknown) => void }).emit('agent/inbox/claimed', {
      agent,
      message: { role: 'user', content: [{ type: 'text', text: '请帮我分析 src/mod_0.ts 的代码结构' }] },
    })

    const visibleAfterRoute = root.tools.getAll(agent).map((t) => t.name)
    expect(visibleAfterRoute).toContain('read')
    expect(visibleAfterRoute).toContain('exit_plan_mode')
    expect(visibleAfterRoute).toContain('stride_dispatch')
    expect(visibleAfterRoute).not.toContain('jira_create_issue')
    expect(visibleAfterRoute).not.toContain('linear_list_cycles')

    // 3. Real SystemPrompt.assemble() appends compact long-tail index in Native mode
    const assembled = await root.systemPrompt.assemble({ scope: agent, agent } as Parameters<typeof root.systemPrompt.assemble>[0])
    const indexSection = assembled.sections.find((s) => s.name === 'token-stride:long-tail-index')
    expect(indexSection?.text).toContain('- jira_create_issue:')
    expect(indexSection?.text).toContain('- linear_list_cycles:')

    // 4. Real async stride_context_pack + stride_batch_edit work through real ToolsService
    const packTool = root.tools.get('stride_context_pack')!
    const packRes = (await packTool.execute({ query: 'handler_12' }, { agent } as never)) as { totalHits: number }
    expect(packRes.totalHits).toBeGreaterThanOrEqual(1)

    const editTool = root.tools.get('stride_batch_edit')!
    policyMode = 'read-only'
    const roRes = (await editTool.execute(
      { edits: [{ path: 'src/mod_0.ts', oldText: 'val_0:', newText: 'changed_0:' }] },
      { agent } as never,
    )) as { ok: boolean; errorCode: string; effectState: string }
    expect(roRes.ok).toBe(false)
    expect(roRes.errorCode).toBe('POLICY_DENIED')
    expect(roRes.effectState).toBe('none')

    policyMode = 'workspace-write'
    const okRes = (await editTool.execute(
      { edits: [{ path: 'src/mod_0.ts', oldText: 'val_0:', newText: 'changed_0:' }] },
      { agent } as never,
    )) as { ok: boolean; effectState: string; appliedFiles: number }
    expect(okRes.ok).toBe(true)
    expect(okRes.effectState).toBe('committed')
    expect(okRes.appliedFiles).toBe(1)
    expect(readFileSync(join(ws, 'src', 'mod_0.ts'), 'utf8')).toContain('changed_0:')

    // 5. Real PTC-only assembly releases restriction and omits long-tail index
    const ptcSectionDispose = root.systemPrompt.section({
      name: 'tools:ptc-only',
      order: 100,
      text: 'PTC-only run_code active',
    })
    const ptcAssembled = await root.systemPrompt.assemble({ scope: agent, agent } as Parameters<typeof root.systemPrompt.assemble>[0])
    expect(ptcAssembled.sections.some((s) => s.name === 'token-stride:long-tail-index')).toBe(false)
    expect(root.tools.getAll(agent).map((t) => t.name)).toContain('jira_create_issue')
    ptcSectionDispose()

    // 6. Teardown removes every stride_* tool cleanly
    await scopeHandle.dispose()
    await pluginFiber.dispose()
    const remaining = root.tools.getAll().map((t) => t.name)
    expect(remaining.filter((n) => n.startsWith('stride_'))).toEqual([])
  })

  it('keeps the Node.js event loop non-blocking under concurrent AsyncTask disk operations', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'token-stride-async-'))
    tempDirs.push(ws)
    mkdirSync(join(ws, 'src'), { recursive: true })
    for (let i = 0; i < 80; i++) {
      writeFileSync(
        join(ws, 'src', `file_${i}.ts`),
        `export function fn_${i}(x: number): number {\n  return x + ${i}\n}\n`.repeat(20),
      )
    }

    const rt = TokenStride.loadStrideRuntime()
    try {
      expect(rt.abiVersion()).toBe(5)
      let ticks = 0
      let running = true
      const tickLoop = () => {
        if (!running) return
        ticks += 1
        setImmediate(tickLoop)
      }
      setImmediate(tickLoop)

      const jobs = await Promise.all([
        rt.scanWorkspace(ws, true),
        rt.contextPack(ws, 'fn_42'),
        rt.contextPack(ws, 'fn_77'),
        rt.outlineFiles(ws, ['src/file_0.ts', 'src/file_1.ts', 'src/file_2.ts']),
        rt.batchRead(ws, [{ path: 'src/file_10.ts' }, { path: 'src/file_20.ts' }]),
      ])
      running = false

      expect(jobs[0]).toHaveLength(80)
      expect(jobs[1].totalHits).toBeGreaterThan(0)
      expect(jobs[2].totalHits).toBeGreaterThan(0)
      expect(jobs[3]).toHaveLength(3)
      expect(jobs[4].items).toHaveLength(2)
      expect(ticks).toBeGreaterThan(0)
    } finally {
      rt.dispose()
    }
  })
})
