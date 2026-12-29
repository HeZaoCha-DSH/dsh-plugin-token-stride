import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, applyWithRuntime, loadStrideRuntime, type StrideRuntimeClient } from '../src/index.js'
import { buildReadKey } from '../src/plugin.js'

const runtimes: StrideRuntimeClient[] = []
const tempDirs: string[] = []

function makeRuntime(): StrideRuntimeClient {
  const rt = loadStrideRuntime()
  runtimes.push(rt)
  return rt
}

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'token-stride-harden-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, '.aws'), { recursive: true })
  mkdirSync(join(dir, 'certs'), { recursive: true })
  writeFileSync(join(dir, '.npmrc'), '//registry.example.com/:_authToken=secret\n')
  writeFileSync(join(dir, '.aws', 'credentials'), '[default]\naws_secret_access_key=nope\n')
  writeFileSync(join(dir, 'certs', 'client.p12'), 'binary-cert-bytes')
  writeFileSync(
    join(dir, 'src', 'tricky.ts'),
    [
      'export function withBraces(x: string): string {',
      '  const close = "}" // }',
      '  const single = \'}\'',
      '  const tpl = `value=${x} }`',
      '  /* block comment } { */',
      '  return close + single + tpl',
      '}',
      'export function afterTricky(): number {',
      '  return 42',
      '}',
      '',
    ].join('\n'),
  )
  return dir
}

const fullConfig = Config({
  enableTelemetry: true,
  enableCompaction: true,
  enableReadDedup: true,
  enableZeroTurnRouting: true,
  enableCodeTools: true,
  shellMaxBytes: 1024,
  jsonMaxBytes: 1024,
})

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('v1.1.0 Security, Stability & Performance Hardening', () => {
  it('fails closed (POLICY_DENIED) in stride_batch_edit when sandboxPolicy is missing or throws', async () => {
    const ws = makeWorkspace()
    for (const mode of ['missing', 'throw'] as const) {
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
          if (service === 'sandboxPolicy' && mode === 'throw') {
            return {
              resolve() {
                throw new Error('policy service down')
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
      applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt, workspaceRootFallback: ws })
      const res = await tools.get('stride_batch_edit')!.execute(
        { edits: [{ path: 'src/tricky.ts', oldText: 'return 42', newText: 'return 99' }] },
        { agent: { session: { id: `s-fc-${mode}` } } },
      )
      expect(res.ok).toBe(false)
      expect(res.effectState).toBe('none')
      expect(res.errorCode).toBe('POLICY_DENIED')
    }
  })

  it('denies unhidden or out-of-scope tools in stride_dispatch and passes agent scope on lookup', async () => {
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const registered = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    let lookupScope: unknown
    registered.set('jira_get_issue', {
      name: 'jira_get_issue',
      description: 'Get Jira issue details',
      parameters: { type: 'object' },
      async execute() {
        return { key: 'TS-1' }
      },
    })
    const agent = { session: { id: 's-scope' } }

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
              registered.set(def.name, def)
              return () => registered.delete(def.name)
            },
            get(name: string, scope?: unknown) {
              lookupScope = scope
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
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const dispatch = registered.get('stride_dispatch')!

    // Without inbox routing, hiddenTools is empty -> denied
    const unrouted = (await dispatch.execute({ name: 'jira_get_issue', args: {} }, { agent })) as { ok: boolean; error: string }
    expect(unrouted.ok).toBe(false)
    expect(unrouted.error).toContain('DISPATCH_DENIED')

    // After routing hides jira_get_issue, dispatch succeeds and passes agent scope
    for (const h of handlers.get('agent/inbox/claimed') ?? []) {
      h({ agent, message: '请分析 src/tricky.ts 的实现' })
    }
    const ok = (await dispatch.execute({ name: 'jira_get_issue', args: {} }, { agent })) as { ok: boolean; result: { key: string } }
    expect(ok.ok).toBe(true)
    expect(ok.result.key).toBe('TS-1')
    expect(lookupScope).toBe(agent)
  })

  it('blocks extended credential paths (.npmrc, .aws/credentials, certs/client.p12) across outline, batchRead and batchEdit', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()
    const targets = ['.npmrc', '.aws/credentials', 'certs/client.p12']

    const outlines = await rt.outlineFiles(ws, targets)
    expect(outlines.every((o) => !o.ok && (o.error ?? '').includes('CREDENTIAL_DENIED'))).toBe(true)

    const reads = await rt.batchRead(ws, targets.map((path) => ({ path })))
    expect(reads.items.every((i) => !i.ok && (i.error ?? '').includes('CREDENTIAL_DENIED'))).toBe(true)

    for (const path of targets) {
      const edit = await rt.batchEdit(ws, false, [{ path, oldText: 'a', newText: 'b' }])
      expect(edit.ok).toBe(false)
      expect(edit.effectState).toBe('none')
      expect(edit.errorMessage ?? '').toContain('CREDENTIAL_DENIED')
    }
  })

  it('keeps brace matching accurate when strings or comments contain braces', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()
    const outline = await rt.outlineFiles(ws, ['src/tricky.ts'])
    expect(outline[0]?.ok).toBe(true)
    const syms = outline[0]?.outline?.symbols ?? []
    expect(syms.map((s) => s.name)).toEqual(['withBraces', 'afterTricky'])
    expect(syms[0]?.startLine).toBe(1)
    expect(syms[0]?.endLine).toBe(7)

    const body = await rt.readSymbols(ws, 'src/tricky.ts', ['withBraces'])
    expect(body.found[0]?.code).toContain('return close + single + tpl')
  })

  it('retains DSH control-plane tools in router and releases Native restriction on PTC-only prompt assembly', async () => {
    const rt = makeRuntime()
    const controlTools = [
      'run_code',
      'exit_plan_mode',
      'ask_user_question',
      'subagent',
      'subagent_fork',
      'todo_write',
      'create_goal',
      'get_goal',
      'update_goal',
      'present',
    ]
    const available = [
      ...controlTools.map((name) => ({ name, description: `Control tool ${name}` })),
      { name: 'jira_sync', description: 'Sync Jira' },
    ]
    const plan = rt.routeTools('explain src/tricky.ts', available, [])
    for (const name of controlTools) {
      expect(plan.allowTools).toContain(name)
    }
    expect(plan.hiddenTools).toContain('jira_sync')

    // Verify PTC-only prompt assembly releases restriction
    let released = false
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register() {
              return () => {}
            },
            getAll() {
              return available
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

    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const agent = {
      session: { id: 's-ptc' },
      ctx: {
        get() {
          return {
            restrict() {
              return () => {
                released = true
              }
            },
          }
        },
      },
    }
    for (const h of handlers.get('agent/inbox/claimed') ?? []) {
      h({ agent, message: 'explain src/tricky.ts' })
    }
    for (const h of handlers.get('system-prompt/assemble') ?? []) {
      const assembled = await (h as (a: unknown, c: unknown, n: () => Promise<{ sections: { name: string; order: number; text: string; interpolate: boolean }[] }>) => Promise<{ sections: { name: string }[] }>)(
        {},
        { agent },
        async () => ({ sections: [{ name: 'tools:ptc-only', order: 100, text: 'PTC mode active', interpolate: false }] }),
      )
      expect(assembled.sections.some((s) => s.name === 'token-stride:long-tail-index')).toBe(false)
    }
    expect(released).toBe(true)
  })

  it('safely handles frozen ToolExecutionResult in tools/result without throwing', () => {
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register() {
              return () => {}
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
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const frozenText = Array.from({ length: 120 }, (_, i) => `test s::c${i} ... ok`).join('\n') + '\ntest result: ok.'
    const frozenResult = Object.freeze({
      content: Object.freeze([{ type: 'text', text: frozenText }]),
      isError: false,
    })

    expect(() => {
      for (const h of handlers.get('tools/result') ?? []) {
        h({ name: 'ops_bash', callId: 'c-frz', agent: { session: { id: 's-frz' } } }, frozenResult)
      }
    }).not.toThrow()
    // Original frozen text remains intact
    expect(frozenResult.content[0]?.text).toBe(frozenText)
  })

  it('refreshes contextPack immediately after invalidateWorkspaceCache sees a newly created file', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()
    const before = await rt.contextPack(ws, 'UNIQUE_MARKER_V110')
    expect(before.totalHits).toBe(0)

    writeFileSync(join(ws, 'src', 'fresh.ts'), 'export const UNIQUE_MARKER_V110 = true\n')
    rt.invalidateWorkspaceCache(ws)
    const after = await rt.contextPack(ws, 'UNIQUE_MARKER_V110')
    expect(after.totalHits).toBe(1)
    expect(after.files[0]?.path).toBe('src/fresh.ts')
  })

  it('reports effectState=committed on success and effectState=none on preflight failure', async () => {
    const rt = makeRuntime()
    const ws = makeWorkspace()

    const fail = await rt.batchEdit(ws, false, [
      { path: 'src/tricky.ts', oldText: 'DOES_NOT_EXIST', newText: 'X' },
    ])
    expect(fail.ok).toBe(false)
    expect(fail.effectState).toBe('none')
    expect(fail.appliedFiles).toBe(0)

    const ok = await rt.batchEdit(ws, false, [
      { path: 'src/tricky.ts', oldText: 'return 42', newText: 'return 100' },
    ])
    expect(ok.ok).toBe(true)
    expect(ok.effectState).toBe('committed')
    expect(ok.appliedFiles).toBe(1)
    expect(rt.abiVersion()).toBe(5)
  })

  it('preserves Windows CRLF Chinese shell lines and renders readable multi-line telemetry/ref outputs', () => {
    const rt = makeRuntime()
    const winOut = '第一行：构建开始\r\n第二行：编译通过\r\n第三行：全部完成\r\n'
    const res = rt.compactShell('s-crlf', winOut, 4096)
    expect(res.compacted).toBe(false)
    expect(res.text).toContain('第一行：构建开始')
    expect(res.text).toContain('第二行：编译通过')
    expect(res.text).toContain('第三行：全部完成')
    expect(res.text).not.toContain('repeated')

    const registered = new Map<string, { output: { render: (a: unknown, v: unknown) => { type: string; text: string }[] } }>()
    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; output: { render: (a: unknown, v: unknown) => { type: string; text: string }[] } }) {
              registered.set(def.name, def)
              return () => {}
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
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const telText = registered.get('stride_telemetry')!.output.render(
      {},
      {
        sessionId: 's-ui',
        runtime: { backend: 'native', platform: 'win32-x64', abiVersion: 5 },
        llmSteps: 2,
        inputTokens: 1000,
        cachedTokens: 600,
        outputTokens: 120,
        cacheHitRatio: 0.6,
        totalToolCalls: 3,
        totalToolErrors: 0,
        totalToolMs: 45,
        rawOutputBytes: 10000,
        compactedOutputBytes: 1000,
        bytesSaved: 9000,
        topToolsByBytes: [{ tool: 'pwsh', calls: 2, rawBytes: 9000, compactedBytes: 900, totalMs: 30 }],
      },
    )[0]?.text ?? ''
    expect(telText).toContain('=== token-stride telemetry (s-ui) ===')
    expect(telText).toContain('Runtime: native (win32-x64, ABI v5)')
    expect(telText).toContain('Output: 10000B -> 1000B (saved 9000B / 90.0%)')
    expect(telText).toContain('\n')

    const refText = registered.get('stride_read_ref')!.output.render(
      {},
      { found: true, text: '1 | 中文第一行\n2 | 中文第二行', totalLines: 2, returnedLines: 2, nextOffset: null, complete: true },
    )[0]?.text ?? ''
    expect(refText).toContain('[stride_read_ref] returned=2/2 lines (complete)\n1 | 中文第一行\n2 | 中文第二行')
    expect(refText).not.toContain('\\n')
  })

  it('releases active tools.restrict before stride_dispatch lookup and keeps skill/read_image/agent/job tools always visible', async () => {
    const rt = makeRuntime()
    const plan = rt.routeTools(
      'explain src/tricky.ts',
      [
        { name: 'read', description: 'Read file' },
        { name: 'skill', description: 'Load skill' },
        { name: 'read_image', description: 'Inspect image' },
        { name: 'wait_agent', description: 'Wait for subagent' },
        { name: 'list_agents', description: 'List subagents' },
        { name: 'job_kill', description: 'Stop background job' },
        { name: 'jira_create_issue', description: 'Create Jira issue' },
        { name: 'slack_post', description: 'Post to Slack' },
      ],
      [],
    )
    for (const alwaysVisible of ['skill', 'read_image', 'wait_agent', 'list_agents', 'job_kill']) {
      expect(plan.allowTools).toContain(alwaysVisible)
      expect(plan.hiddenTools).not.toContain(alwaysVisible)
    }
    expect(plan.hiddenTools).toContain('jira_create_issue')
    expect(plan.hiddenTools).toContain('slack_post')

    // Simulate real DSH host where scopedTools.restrict({ allow }) hides tools from toolsService.get(name, agent)
    const activeAllowRef: { current: Set<string> | null } = { current: null }
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const registered = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const allTools = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>([
      ['read', { name: 'read', description: 'Read file', parameters: {}, execute: async () => ({ ok: true }) }],
      ['jira_create_issue', { name: 'jira_create_issue', description: 'Create Jira issue', parameters: {}, execute: async () => ({ created: 'JIRA-9' }) }],
      ['slack_post', { name: 'slack_post', description: 'Post to Slack', parameters: {}, execute: async () => ({ posted: true }) }],
    ])

    const agent = {
      session: { id: 's-scoped-dispatch' },
      ctx: {
        get(service: string) {
          if (service === 'tools') {
            return {
              restrict({ allow }: { allow: string[] }) {
                activeAllowRef.current = new Set(allow)
                return () => {
                  activeAllowRef.current = null
                }
              },
            }
          }
          return undefined
        },
      },
    }

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
              registered.set(def.name, def)
              allTools.set(def.name, def)
              return () => registered.delete(def.name)
            },
            getAll() {
              return Array.from(allTools.values()).filter((t) => activeAllowRef.current === null || activeAllowRef.current.has(t.name))
            },
            get(name: string) {
              if (activeAllowRef.current !== null && !activeAllowRef.current.has(name)) return undefined
              return allTools.get(name)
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

    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    for (const h of handlers.get('agent/inbox/claimed') ?? []) {
      h({ agent, message: '请分析 src/tricky.ts' })
    }
    // Both jira_create_issue and slack_post are hidden by activeAllow right now
    expect(activeAllowRef.current?.has('jira_create_issue')).toBe(false)
    expect(activeAllowRef.current?.has('slack_post')).toBe(false)

    // stride_dispatch MUST temporarily release restriction, execute jira_create_issue, and keep slack_post restricted!
    const dispatch = registered.get('stride_dispatch')!
    const res = (await dispatch.execute({ name: 'jira_create_issue', args: {} }, { agent })) as { ok: boolean; result?: { created: string } }
    expect(res.ok).toBe(true)
    expect(res.result?.created).toBe('JIRA-9')
    expect(activeAllowRef.current?.has('jira_create_issue')).toBe(true)
    expect(activeAllowRef.current?.has('slack_post')).toBe(false)

    // Verify team_task_* / send_message / workflow are always visible in CORE_TOOLS
    const teamPlan = rt.routeTools(
      'implement feature',
      [
        { name: 'read', description: 'Read file' },
        { name: 'team_task_create', description: 'Create team task' },
        { name: 'team_task_list', description: 'List team tasks' },
        { name: 'team_task_get', description: 'Get team task' },
        { name: 'team_task_update', description: 'Update team task' },
        { name: 'send_message', description: 'Send message to agent' },
        { name: 'workflow', description: 'Run workflow' },
        { name: 'slack_post', description: 'Post to Slack' },
      ],
      [],
    )
    for (const t of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'send_message', 'workflow']) {
      expect(teamPlan.allowTools).toContain(t)
      expect(teamPlan.hiddenTools).not.toContain(t)
    }
    expect(teamPlan.hiddenTools).toContain('slack_post')
  })

  it('supports parallel/repeat stride_dispatch, returns TOOL_UNAVAILABLE_IN_SCOPE, protects root session from subagent eviction, and honors fullPowerSessions', async () => {
    const fpSymbol = Symbol.for('dsh.harness.fullPowerSessions')
    const rt = makeRuntime()
    const plan = rt.routeTools(
      '写一份总结报告',
      [
        { name: 'read', description: 'Read' },
        { name: 'pwsh', description: 'PowerShell' },
        { name: 'bash', description: 'Bash' },
        { name: 'write', description: 'Write' },
        { name: 'edit', description: 'Edit' },
        { name: 'apply_patch', description: 'Patch' },
        { name: 'jira_create_issue', description: 'Create Jira issue' },
      ],
      [],
    )
    for (const core of ['pwsh', 'bash', 'write', 'edit', 'apply_patch']) {
      expect(plan.allowTools).toContain(core)
      expect(plan.hiddenTools).not.toContain(core)
    }
    expect(plan.hiddenTools).toContain('jira_create_issue')

    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const registered = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const restrictions = new Map<string, Set<string> | null>()
    let allowLookup = true

    const allTools = new Map<string, { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }>([
      ['read', { name: 'read', description: 'Read file', parameters: {}, execute: async () => ({ ok: true }) }],
      ['pwsh', { name: 'pwsh', description: 'Run pwsh', parameters: {}, execute: async () => ({ ok: true }) }],
      ['jira_create_issue', { name: 'jira_create_issue', description: 'Create Jira', parameters: {}, execute: async (a) => ({ ok: true, a }) }],
      ['slack_post', { name: 'slack_post', description: 'Post Slack', parameters: {}, execute: async () => ({ ok: true }) }],
    ])

    const makeAgent = (id: string, isSub = false) => ({
      session: { id, header: isSub ? { origin: 'subagent', delegationDepth: 1 } : { origin: 'user', delegationDepth: 0 } },
      ctx: {
        get(service: string) {
          if (service === 'tools') {
            return {
              restrict({ allow }: { allow: string[] }) {
                restrictions.set(id, new Set(allow))
                return () => {
                  restrictions.set(id, null)
                }
              },
            }
          }
          return undefined
        },
      },
    })

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; description: string; parameters: unknown; execute: (args: unknown, exec: unknown) => Promise<unknown> }) {
              registered.set(def.name, def)
              allTools.set(def.name, def)
              return () => registered.delete(def.name)
            },
            getAll() {
              return Array.from(allTools.values())
            },
            get(name: string) {
              if (!allowLookup && name === 'slack_post') return undefined
              return allTools.get(name)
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

    try {
      applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
      const rootAgent = makeAgent('s-root-keep', false)
      for (const h of handlers.get('agent/inbox/claimed') ?? []) {
        h({ agent: rootAgent, message: '请分析 src/tricky.ts' })
      }
      // Spawn 265 subagents (> MAX_SESSIONS=256); root session must NOT be evicted!
      for (let i = 0; i < 265; i += 1) {
        const subAgent = makeAgent(`s-sub-${i}`, true)
        for (const h of handlers.get('agent/inbox/claimed') ?? []) {
          h({ agent: subAgent, message: 'analyze child task' })
        }
      }

      const dispatch = registered.get('stride_dispatch')!
      // Parallel batch calls to the same hidden tool must both succeed
      const [p1, p2] = (await Promise.all([
        dispatch.execute({ name: 'jira_create_issue', args: { id: 1 } }, { agent: rootAgent }),
        dispatch.execute({ name: 'jira_create_issue', args: { id: 2 } }, { agent: rootAgent }),
      ])) as [{ ok: boolean }, { ok: boolean }]
      expect(p1.ok).toBe(true)
      expect(p2.ok).toBe(true)

      // Unavailable in scope gives explicit non-retryable hint
      allowLookup = false
      const unavail = (await dispatch.execute({ name: 'slack_post', args: {} }, { agent: rootAgent })) as { ok: boolean; error: string }
      expect(unavail.ok).toBe(false)
      expect(unavail.error).toContain('TOOL_UNAVAILABLE_IN_SCOPE')
      allowLookup = true

      // Full-Power mode releases tool restriction, skips read dedup, and relaxes shell compaction to >=32KiB
      const fpMap = new Map<string, { enabled: boolean }>()
      fpMap.set('s-root-keep', { enabled: true })
      ;(globalThis as Record<symbol, unknown>)[fpSymbol] = fpMap
      for (const h of handlers.get('agent/inbox/claimed') ?? []) {
        h({ agent: rootAgent, message: '继续深入分析' })
      }
      expect(restrictions.get('s-root-keep')).toBeNull()

      const payload10k = `${Array.from({ length: 650 }, (_, i) => `step-${i}: status=ok output=verified`).join('\n')}\nDONE`
      expect(Buffer.byteLength(payload10k, 'utf8')).toBeGreaterThan(8192)
      const shellRes = { content: [{ type: 'text', text: payload10k }], isError: false }
      for (const h of handlers.get('tools/result') ?? []) {
        h({ name: 'pwsh', callId: 'c-fp-sh', agent: rootAgent }, shellRes)
      }
      expect(shellRes.content[0]?.text).toBe(payload10k)

      const readPayload = 'export const fullPowerRead = true\n'.repeat(120)
      const readRes1 = { content: [{ type: 'text', text: readPayload }], isError: false }
      const readRes2 = { content: [{ type: 'text', text: readPayload }], isError: false }
      for (const h of handlers.get('tools/result') ?? []) {
        h({ name: 'read', callId: 'c-fp-r1', agent: rootAgent, args: { path: 'src/fp.ts' } }, readRes1)
        h({ name: 'read', callId: 'c-fp-r2', agent: rootAgent, args: { path: 'src/fp.ts' } }, readRes2)
      }
      expect(readRes2.content[0]?.text).toBe(readPayload)
    } finally {
      delete (globalThis as Record<symbol, unknown>)[fpSymbol]
    }
  })
})

type HookHandler = (...args: unknown[]) => unknown
type PreExecuteHook = (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>
type ResultHook = (exec: unknown, result: unknown) => void

function collectHookCtx(): {
  handlers: Map<string, HookHandler[]>
  fakeCtx: { get(service: string): unknown; on(event: string, fn: HookHandler): () => void; effect(): void }
} {
  const handlers = new Map<string, HookHandler[]>()
  const fakeCtx = {
    get(service: string) {
      if (service === 'tools') {
        return {
          register() {
            return () => {}
          },
        }
      }
      return undefined
    },
    on(event: string, fn: HookHandler) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    effect() {},
  }
  return { handlers, fakeCtx }
}

function firstHook(handlers: Map<string, HookHandler[]>, event: string): HookHandler {
  const handler = handlers.get(event)?.[0]
  if (!handler) throw new Error(`missing hook handler: ${event}`)
  return handler
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('REQ-102 hook hygiene and Windows read-dedup normalization', () => {
  it('clears inflightStart on deny and throw, then times a later allow for the same callId', async () => {
    const { handlers, fakeCtx } = collectHookCtx()
    const rt = makeRuntime()
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const preExecute = firstHook(handlers, 'tools/pre-execute') as unknown as PreExecuteHook
    const onResult = firstHook(handlers, 'tools/result') as unknown as ResultHook
    const denyExec = { name: 'demo_tool', callId: 'c-inflight-deny', agent: { session: { id: 's-inflight-deny' } } }
    const throwExec = { name: 'demo_tool', callId: 'c-inflight-throw', agent: { session: { id: 's-inflight-throw' } } }
    const makeResult = () => ({ content: [{ type: 'text', text: 'demo tool output' }], isError: false })

    // Downstream deny: a stale inflightStart would make tools/result record a positive duration.
    await expect(preExecute(denyExec, async () => ({ kind: 'deny', reason: 'policy' }))).resolves.toEqual({ kind: 'deny', reason: 'policy' })
    await sleep(20)
    onResult(denyExec, makeResult())
    expect(rt.telemetrySnapshot('s-inflight-deny')?.totalToolMs ?? -1).toBe(0)

    // Downstream block is cleaned the same way.
    await expect(preExecute(denyExec, async () => ({ kind: 'block' }))).resolves.toEqual({ kind: 'block' })
    await sleep(20)
    onResult(denyExec, makeResult())
    expect(rt.telemetrySnapshot('s-inflight-deny')?.totalToolMs ?? -1).toBe(0)

    // A later allow with the same callId must start a fresh timing window.
    await expect(preExecute(denyExec, async () => ({ kind: 'allow' }))).resolves.toEqual({ kind: 'allow' })
    await sleep(25)
    onResult(denyExec, makeResult())
    const denySession = rt.telemetrySnapshot('s-inflight-deny')
    expect(denySession?.totalToolCalls).toBe(3)
    expect(denySession?.totalToolMs ?? 0).toBeGreaterThanOrEqual(15)

    // Downstream throw: the original error is rethrown and the stale entry is removed.
    const boom = new Error('downstream pre-execute failed')
    const rejected = preExecute(throwExec, async () => {
      throw boom
    })
    await expect(rejected).rejects.toThrow('downstream pre-execute failed')
    await expect(rejected).rejects.toBe(boom)
    await sleep(20)
    onResult(throwExec, makeResult())
    expect(rt.telemetrySnapshot('s-inflight-throw')?.totalToolMs ?? -1).toBe(0)

    // The same callId still gets a normal timing window after a successful pre-execute.
    await expect(preExecute(throwExec, async () => ({ kind: 'allow' }))).resolves.toEqual({ kind: 'allow' })
    await sleep(25)
    onResult(throwExec, makeResult())
    const throwSession = rt.telemetrySnapshot('s-inflight-throw')
    expect(throwSession?.totalToolCalls).toBe(2)
    expect(throwSession?.totalToolMs ?? 0).toBeGreaterThanOrEqual(15)
  })

  it('folds unchanged read results across Windows path and argument spellings through tools/result', () => {
    const { handlers, fakeCtx } = collectHookCtx()
    const rt = makeRuntime()
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const onResult = firstHook(handlers, 'tools/result') as unknown as ResultHook
    const sessionId = 's-win-read-dedup'
    const payload = Array.from(
      { length: 80 },
      (_, i) => `export const dedupLine${i} = 'token-stride read dedup payload line ${i}'`,
    ).join('\n')
    const isWin = process.platform === 'win32'
    const cases: { args: Record<string, string>; callId: string }[] = [
      { args: { filePath: 'src\\tricky.ts' }, callId: 'c-win-read-1' },
      { args: { file_path: 'src/tricky.ts' }, callId: 'c-win-read-2' },
      { args: { path: isWin ? 'SRC/TRICKY.TS' : 'src/tricky.ts' }, callId: 'c-win-read-3' },
      { args: { target_file: isWin ? 'src\\TRICKY.TS' : 'src/tricky.ts' }, callId: 'c-win-read-4' },
    ]
    const results = cases.map(({ args, callId }) => {
      const result = { content: [{ type: 'text', text: payload }], isError: false }
      onResult({ name: 'read', callId, agent: { session: { id: sessionId } }, args }, result)
      return result
    })
    expect(results[0]?.content[0]?.text).toBe(payload)
    for (const result of results.slice(1)) {
      const text = result.content[0]?.text ?? ''
      expect(text).toContain('[token-stride dedup]')
      expect(text).toContain('unchanged')
      expect(text).toContain('src/tricky.ts:1:0')
      expect(text).not.toBe(payload)
    }
  })
})

describe('buildReadKey normalization', () => {
  it('maps Windows path and argument spellings to one dedup key and preserves offset/limit', () => {
    expect(buildReadKey('read', { filePath: 'src\\tricky.ts' }, 'win32')).toBe('src/tricky.ts:1:0')
    expect(buildReadKey('read', { file_path: 'src/tricky.ts' }, 'win32')).toBe('src/tricky.ts:1:0')
    expect(buildReadKey('read', { path: 'SRC/TRICKY.TS' }, 'win32')).toBe('src/tricky.ts:1:0')
    expect(buildReadKey('read', { target_file: 'src\\TRICKY.TS' }, 'win32')).toBe('src/tricky.ts:1:0')
    expect(buildReadKey('read', { path: 'src\\a.ts', offset: 5, limit: 10 }, 'win32')).toBe('src/a.ts:5:10')
  })

  it('keeps path precedence, type guards, non-Windows case and the no-path fallback', () => {
    expect(buildReadKey('read', { path: 'A/B.ts', file_path: 'c/d.ts', filePath: 'e/f.ts', target_file: 'g/h.ts' }, 'win32')).toBe('a/b.ts:1:0')
    expect(buildReadKey('read', { path: 42, filePath: ['x'], target_file: 'src\\b.ts' }, 'win32')).toBe('src/b.ts:1:0')
    expect(buildReadKey('read', { path: 'SRC/A.ts', file_path: 'src\\B.ts' }, 'linux')).toBe('SRC/A.ts:1:0')
    expect(buildReadKey('read', { filePath: 'src\\Mixed.ts' }, 'darwin')).toBe('src/Mixed.ts:1:0')
    expect(buildReadKey('read', { offset: 2 }, 'win32')).toBe('read:{"offset":2}')
    expect(buildReadKey('read', undefined, 'win32')).toBe('read:{}')
  })
})

describe('v1.4.3 Agent-Scoped Routing & Sandbox Multi-Root Parity (REQ-405)', () => {
  it('excludes agent-scoped tools (cua_run_code, document_*) from compactIndex and tools.restrict allowlists while allowing dispatch', async () => {
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
    const inherited = new Map<string, { name: string; description: string; parameters: unknown; execute: () => Promise<unknown> }>([
      ['read', { name: 'read', description: 'Read file', parameters: {}, async execute() { return {} } }],
      ['edit', { name: 'edit', description: 'Edit file', parameters: {}, async execute() { return {} } }],
      ['schedule_edit', { name: 'schedule_edit', description: 'Edit schedule', parameters: {}, async execute() { return {} } }],
      ['terminal_open', { name: 'terminal_open', description: 'Open terminal', parameters: {}, async execute() { return {} } }],
    ])
    const agentOnly = new Map<string, { name: string; description: string; parameters: unknown; execute: () => Promise<unknown> }>([
      ['cua_run_code', { name: 'cua_run_code', description: 'Run CUA program', parameters: {}, async execute() { return { cua: true } } }],
      ['document_render', { name: 'document_render', description: 'Render office doc', parameters: {}, async execute() { return { rendered: 1 } } }],
    ])
    let lastRestrictAllow: string[] | undefined
    const agent = {
      session: { id: 's-agent-scoped' },
      ctx: {
        get(k: string) {
          if (k === 'tools') {
            return {
              restrict(opts: { allow: string[] }) {
                for (const name of opts.allow) {
                  if (!inherited.has(name)) {
                    throw new Error(`non-inherited tool in restrict allowlist: ${name}`)
                  }
                }
                lastRestrictAllow = opts.allow
                return () => {}
              },
            }
          }
          return undefined
        },
      },
    }

    const fakeCtx = {
      get(service: string) {
        if (service === 'tools') {
          return {
            register(def: { name: string; description: string; parameters: unknown; execute: () => Promise<unknown> }) {
              inherited.set(def.name, def)
              return () => inherited.delete(def.name)
            },
            get(name: string, scope?: unknown) {
              return (scope === agent ? agentOnly.get(name) : undefined) ?? inherited.get(name)
            },
            getAll(scope?: unknown) {
              return scope === agent
                ? [...inherited.values(), ...agentOnly.values()]
                : [...inherited.values()]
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
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })

    // Prompt mentions "opened", "edit", "code", and "document" — previously unlocked schedule_edit/terminal_open
    // AND would have pushed agent-scoped cua_run_code/document_render into restrict({ allow }) (throwing!).
    for (const h of handlers.get('agent/inbox/claimed') ?? []) {
      h({ agent, message: 'Session opened: please edit sample.ts code and check document formatting' })
    }

    expect(lastRestrictAllow).toBeDefined()
    expect(lastRestrictAllow).not.toContain('cua_run_code')
    expect(lastRestrictAllow).not.toContain('document_render')
    expect(lastRestrictAllow).not.toContain('schedule_edit')
    expect(lastRestrictAllow).not.toContain('terminal_open')

    // Assemble system prompt and verify compactIndex hides schedule_edit & terminal_open, NOT cua_run_code/document_render
    const assemble = handlers.get('system-prompt/assemble')?.[0] as
      | ((a: unknown, c: unknown, next: () => Promise<{ sections: { name: string; text: string }[] }>) => Promise<{ sections: { name: string; text: string }[] }>)
      | undefined
    const assembled = await assemble!({}, { agent }, async () => ({ sections: [] }))
    const indexText = assembled.sections.find((s) => s.name === 'token-stride:long-tail-index')?.text ?? ''
    expect(indexText).toContain('schedule_edit')
    expect(indexText).toContain('terminal_open')
    expect(indexText).not.toContain('cua_run_code')
    expect(indexText).not.toContain('document_render')

    // Defensive forward: if the model calls stride_dispatch on an agent-scoped tool, it still succeeds without restriction errors
    const dispatch = inherited.get('stride_dispatch') as unknown as {
      execute: (a: unknown, e: unknown) => Promise<{ ok: boolean; result?: unknown }>
    }
    const dispatched = await dispatch.execute({ name: 'document_render', args: {} }, { agent })
    expect(dispatched.ok).toBe(true)
    expect(dispatched.result).toEqual({ rendered: 1 })
  })

  it('honors sandboxPolicy additionalWritableRoots and danger-full-access while still blocking external credential files', async () => {
    const primaryWs = makeWorkspace()
    const externalAuditDir = mkdtempSync(join(tmpdir(), 'token-stride-external-'))
    tempDirs.push(externalAuditDir)
    mkdirSync(join(externalAuditDir, 'src'), { recursive: true })
    mkdirSync(join(externalAuditDir, 'certs'), { recursive: true })
    const extSample = join(externalAuditDir, 'src', 'ext.ts')
    const extCredKey = join(externalAuditDir, 'certs', 'private.pem')
    writeFileSync(extSample, 'export const EXT_VAL = 10\n')
    writeFileSync(extCredKey, 'PRIVATE-KEY-PLACEHOLDER\n')

    let currentPolicy: { workspaceRoot: string; mode: string; additionalWritableRoots?: string[] } = {
      workspaceRoot: primaryWs,
      mode: 'workspace-write',
    }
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
          return { resolve: () => currentPolicy }
        }
        return undefined
      },
      on() {
        return () => {}
      },
      effect() {},
    }

    const rt = makeRuntime()
    applyWithRuntime(fakeCtx as never, fullConfig, { runtime: rt })
    const exec = { agent: { session: { id: 's-multi-root' } } }

    // 1. Standard workspace-write without grant rejects external path
    const deniedOutline = (await tools.get('stride_outline')!.execute({ paths: [extSample] }, exec)) as {
      items: { ok: boolean; error?: string }[]
    }
    expect(deniedOutline.items[0]?.ok).toBe(false)
    expect(deniedOutline.items[0]?.error).toContain('POLICY_DENIED')

    // 2. additionalWritableRoots grant allows external worktree/scratch dir
    currentPolicy = {
      workspaceRoot: primaryWs,
      mode: 'workspace-write',
      additionalWritableRoots: [externalAuditDir],
    }
    const grantedOutline = (await tools.get('stride_outline')!.execute({ paths: [extSample] }, exec)) as {
      items: { ok: boolean; outline?: { lineCount: number } }[]
    }
    expect(grantedOutline.items[0]?.ok).toBe(true)

    // 3. danger-full-access allows external absolute outline, batch_read, context_pack, and batch_edit
    currentPolicy = {
      workspaceRoot: primaryWs,
      mode: 'danger-full-access',
    }
    const edited = await tools.get('stride_batch_edit')!.execute(
      { edits: [{ path: extSample, oldText: 'EXT_VAL = 10', newText: 'EXT_VAL = 99' }] },
      exec,
    )
    expect(edited.ok).toBe(true)
    const packed = await tools.get('stride_context_pack')!.execute(
      { query: 'EXT_VAL', subPath: join(externalAuditDir, 'src') },
      exec,
    )
    expect(packed.totalHits).toBe(1)

    // 4. Even under danger-full-access, external credential paths (certs/private.pem) remain strictly blocked
    const credRead = (await tools.get('stride_batch_read')!.execute(
      { items: [{ path: extCredKey }] },
      exec,
    )) as { items: { ok: boolean; error?: string }[] }
    expect(credRead.items[0]?.ok).toBe(false)
    expect(credRead.items[0]?.error).toContain('CREDENTIAL_DENIED')

    // 5. Missing file inside a non-existent subdirectory under danger-full-access reports NOT_FOUND cleanly,
    // while bare home/drive root targets refuse to widen workspaceRoot to the OS root.
    const missingNested = (await tools.get('stride_outline')!.execute(
      { paths: [join(externalAuditDir, 'no-such-dir', 'missing.ts')] },
      exec,
    )) as { items: { ok: boolean; error?: string }[] }
    expect(missingNested.items[0]?.ok).toBe(false)
    expect(missingNested.items[0]?.error).toContain('NOT_FOUND')
  })
})
