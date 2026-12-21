import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadStrideRuntime } from '../src/native.js'

describe('zero-crash pure-JS fallback runtime', () => {
  it('falls back cleanly when native addon is missing and throws only when requireNative=true', () => {
    const missing = join(tmpdir(), 'definitely-missing-stride-core.node')
    const rt = loadStrideRuntime({ addonPath: missing })
    const info = rt.runtimeInfo()
    expect(info.backend).toBe('js-fallback')
    expect(info.abiVersion).toBe(5)
    expect(info.fallbackReason).toBeTruthy()
    rt.dispose()

    expect(() => loadStrideRuntime({ addonPath: missing, requireNative: true })).toThrow(
      /failed to load native addon/,
    )
  })

  it('matches compaction, ref read, dedup, telemetry, and routing control-plane safety', () => {
    const rt = loadStrideRuntime({ addonPath: join(tmpdir(), 'missing-addon.node') })
    const sid = 'fb-session'
    const log = [
      ...Array.from({ length: 120 }, (_, i) => `\x1b[32mtest\x1b[0m suite::ok_${i} ... ok`),
      'test suite::boom ... FAILED',
      'assertion failed',
      'test result: FAILED. 120 passed; 1 failed;',
    ].join('\r\n')
    const comp = rt.compactShell(sid, log, 1024)
    expect(comp.compacted).toBe(true)
    expect(comp.text).toContain('FAILED')
    expect(comp.refId).toMatch(/^ref:out-\d+$/)
    const ref = rt.readRef(sid, comp.refId ?? '', 1, 20, 'FAILED')
    expect(ref.found).toBe(true)
    expect(ref.text).toContain('FAILED')

    const jsonBig = JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ id: i, text: 'payload '.repeat(12) })))
    const jc = rt.compactJson(sid, jsonBig, 1024)
    expect(jc.compacted).toBe(true)
    expect(jc.kind).toBe('json-summary')

    const d1 = rt.dedupRead(sid, 'src/a.ts:1:0', 'c1', 'line1\nline2\nline3\nline4\nline5', [])
    expect(d1.kind).toBe('full')
    const d2 = rt.dedupRead(sid, 'src/a.ts:1:0', 'c2', 'line1\nline2\nline3\nline4\nline5', ['c1'])
    expect(d2.kind).toBe('unchanged')
    const d3 = rt.dedupRead(sid, 'src/a.ts:1:0', 'c3', 'line1\nline2\nchanged\nline4\nline5', ['c1'])
    expect(d3.kind).toBe('diff')

    const plan = rt.routeTools(
      'run cargo test',
      [
        { name: 'exit_plan_mode', description: 'exit plan' },
        { name: 'read', description: 'read' },
        { name: 'ops_bash', description: 'shell' },
        { name: 'jira_create_issue', description: 'create jira issue' },
      ],
      [],
    )
    expect(plan.allowTools).toContain('exit_plan_mode')
    expect(plan.allowTools).toContain('ops_bash')
    expect(plan.hiddenTools).toContain('jira_create_issue')

    rt.recordToolCall(sid, 'ops_bash', 12, comp.rawBytes, comp.compactedBytes, false)
    const snap = rt.telemetrySnapshot(sid)
    expect(snap?.bytesSaved).toBeGreaterThan(0)
    rt.disposeSession(sid)
    expect(rt.telemetrySnapshot(sid)).toBeNull()
    rt.dispose()
  })

  it('enforces credential firewall, readOnly fail-closed, outline/symbol, and CAS batch edit', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'stride-fb-ws-'))
    const rt = loadStrideRuntime({ addonPath: join(tmpdir(), 'missing-addon.node') })
    try {
      mkdirSync(join(ws, 'src'), { recursive: true })
      writeFileSync(join(ws, '.env'), 'SECRET=123\n', 'utf8')
      writeFileSync(
        join(ws, 'src', 'demo.ts'),
        'export function greet(name: string): string {\n  return `hi ${name}`\n}\n',
        'utf8',
      )

      const blocked = await rt.outlineFiles(ws, ['.env', '../escape.ts'])
      expect(blocked[0]?.ok).toBe(false)
      expect(blocked[0]?.error).toContain('CREDENTIAL_DENIED')
      expect(blocked[1]?.ok).toBe(false)
      expect(blocked[1]?.error).toContain('POLICY_DENIED')

      const outlines = await rt.outlineFiles(ws, ['src/demo.ts'])
      expect(outlines[0]?.ok).toBe(true)
      const rev = outlines[0]?.outline?.revision
      expect(rev).toMatch(/^[0-9a-f]{16}$/)

      const sym = await rt.readSymbols(ws, 'src/demo.ts', ['greet'])
      expect(sym.found).toHaveLength(1)
      expect(sym.found[0]?.code).toContain('return `hi ${name}`')

      const ro = await rt.batchEdit(ws, true, [{ path: 'src/demo.ts', oldText: 'hi', newText: 'hello' }])
      expect(ro.ok).toBe(false)
      expect(ro.effectState).toBe('none')
      expect(ro.errorCode).toBe('POLICY_DENIED')

      const conflict = await rt.batchEdit(ws, false, [
        { path: 'src/demo.ts', oldText: 'hi', newText: 'hello', expectedRevision: '0000000000000000' },
      ])
      expect(conflict.ok).toBe(false)
      expect(conflict.errorCode).toBe('REVISION_CONFLICT')

      const applied = await rt.batchEdit(ws, false, [
        { path: 'src/demo.ts', oldText: 'hi', newText: 'hello', expectedRevision: rev },
      ])
      expect(applied.ok).toBe(true)
      expect(applied.effectState).toBe('committed')
      expect(readFileSync(join(ws, 'src', 'demo.ts'), 'utf8')).toContain('hello ${name}')

      const pack = await rt.contextPack(ws, 'hello', undefined, 1000)
      expect(pack.totalHits).toBe(1)
      expect(pack.files[0]?.path).toBe('src/demo.ts')

      // Strict UTF-8 decoding rejects invalid bytes instead of emitting U+FFFD mojibake.
      writeFileSync(join(ws, 'src', 'bad.bin'), Buffer.from([0x80, 0xff, 0xfe, 0x41]))
      const badRes = await rt.outlineFiles(ws, ['src/bad.bin'])
      expect(badRes[0]?.ok).toBe(false)
      expect(badRes[0]?.error).toContain('ERR_INVALID_ENCODING')

      // OSC sequences are stripped and Emoji surrogate pairs are never split.
      const oscOut = `\x1b]0;Window Title\x07${'🚀'.repeat(40)}\n${'✅ pass\r\n'.repeat(80)}`
      const oscComp = rt.compactShell('osc-s', oscOut, 512)
      expect(oscComp.text).not.toContain('Window Title')
      expect(oscComp.text).not.toContain('\uFFFD')

      const emojiDesc = `🚀${'中文'.repeat(30)}${'🎉'.repeat(30)}`
      const routed = rt.routeTools('hello', [{ name: 'ext_emoji', description: emojiDesc }], [])
      expect(routed.compactIndex).not.toContain('\uFFFD')
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(routed.compactIndex)).toBe(false)
    } finally {
      rt.dispose()
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
