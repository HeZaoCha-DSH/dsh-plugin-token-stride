import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'token-stride-test-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'auth.ts'),
    [
      "import { verify } from './jwt.js'",
      '',
      '/// Validates bearer token and returns user id.',
      'export function verifyAuthToken(token: string): string {',
      '  if (!token) throw new Error("empty")',
      '  return verify(token)',
      '}',
      '',
      'export class SessionManager {',
      '  refresh(id: string) {',
      '    return verifyAuthToken(id)',
      '  }',
      '}',
      '',
    ].join('\n'),
  )
  writeFileSync(join(dir, '.env'), 'SECRET_KEY=top-secret\n')
  return dir
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Phase 2 & Phase 3: Zero-Turn Routing, Direct Dispatch & AST Code Intelligence', () => {
  it('routes tools zero-turn with monotonic unlock and hides long-tail MCP tools into compact index', () => {
    const rt = makeRuntime()
    const available = [
      { name: 'read', description: 'Read file' },
      { name: 'ops_bash', description: 'Execute bash command' },
      { name: 'jira_create_issue', description: 'Create Jira issue in project' },
      { name: 'notion_search', description: 'Search Notion workspace pages' },
      { name: 'linear_list_cycles', description: 'List Linear sprint cycles' },
    ]
    const turn1 = rt.routeTools('帮我运行 vitest 测试', available, [])
    expect(turn1.allowTools).toContain('ops_bash')
    expect(turn1.hiddenTools).toContain('jira_create_issue')
    expect(turn1.hiddenTools).toContain('linear_list_cycles')
    expect(turn1.compactIndex).toContain('- jira_create_issue: Create Jira issue in project')

    const turn2 = rt.routeTools('Create a jira issue for the bug', available, turn1.allowTools)
    expect(turn2.allowTools).toContain('ops_bash')
    expect(turn2.allowTools).toContain('jira_create_issue')
    expect(turn2.hiddenTools).not.toContain('jira_create_issue')
  })

  it('scans workspace in-process, skips credentials, extracts outlines, symbols, and builds bounded context pack', async () => {
    const rt = makeRuntime()
    const ws = makeTempWorkspace()

    const files = await rt.scanWorkspace(ws, true)
    expect(files.map((f) => f.relPath)).toEqual(['src/auth.ts'])

    const outlines = await rt.outlineFiles(ws, ['src/auth.ts', '.env'])
    expect(outlines[0]?.ok).toBe(true)
    expect(outlines[0]?.outline?.symbols.map((s) => s.name)).toEqual(['verifyAuthToken', 'SessionManager'])
    expect(outlines[1]?.ok).toBe(false)
    expect(outlines[1]?.error).toContain('CREDENTIAL_DENIED')

    const sym = await rt.readSymbols(ws, 'src/auth.ts', ['verifyAuthToken', 'nope'])
    expect(sym.found).toHaveLength(1)
    expect(sym.found[0]?.code).toContain('Validates bearer token')
    expect(sym.missing).toEqual(['nope'])

    const pack = await rt.contextPack(ws, 'verifyAuthToken', undefined, 1024)
    expect(pack.totalHits).toBeGreaterThanOrEqual(2)
    expect(pack.files[0]?.path).toBe('src/auth.ts')
    expect(pack.files[0]?.snippets.length).toBeGreaterThan(0)
  })

  it('dispatches hidden long-tail tools in the same turn via stride_dispatch and rejects unhidden ones', async () => {
    const registered = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    registered.set('jira_create_issue', {
      name: 'jira_create_issue',
      description: 'Create Jira issue',
      parameters: { type: 'object', required: ['title'] },
      async execute(args: unknown) {
        return { created: true, args }
      },
    })
    registered.set('ops_bash', {
      name: 'ops_bash',
      description: 'Run ops shell command',
      parameters: { type: 'object', required: ['command'] },
      async execute() {
        return { executed: true }
      },
    })

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
              registered.set(def.name, def)
              return () => registered.delete(def.name)
            },
            get(name: string) {
              return registered.get(name)
            },
            getAll() {
              return Array.from(registered.values())
            },
          }
        }
        return undefined
      },
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? []
        list.push(fn)
        handlers.set(event, list)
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

    // Route turn 1 for reading code: jira_create_issue and ops_bash are placed into hiddenTools
    const agent = { session: { id: 's-disp' } }
    for (const h of handlers.get('agent/inbox/claimed') ?? []) {
      h({ agent, message: '请查看 src/auth.ts 文件结构' })
    }

    const dispatch = registered.get('stride_dispatch')!
    // Allowed: genuinely hidden long-tail tool
    const res = (await dispatch.execute(
      { name: 'jira_create_issue', args: { title: 'Fix token leak' } },
      { agent },
    )) as { ok: boolean; result: { created: boolean } }
    expect(res.ok).toBe(true)
    expect(res.result.created).toBe(true)

    // Idempotent & parallel-safe: repeat/parallel dispatch of an already-unlocked tool still succeeds
    const repeat = (await dispatch.execute(
      { name: 'jira_create_issue', args: { title: 'Again' } },
      { agent },
    )) as { ok: boolean; result: { created: boolean } }
    expect(repeat.ok).toBe(true)
    expect(repeat.result.created).toBe(true)

    // Denied: unknown/arbitrary tool not in hiddenTools
    const bad = (await dispatch.execute(
      { name: 'arbitrary_unlisted_tool', args: {} },
      { agent },
    )) as { ok: boolean; error: string }
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('DISPATCH_DENIED')
  })
})
