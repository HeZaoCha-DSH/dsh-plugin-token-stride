#!/usr/bin/env node
/**
 * Real local DeepSeek Harness CLI (`dsh`) isolated profile smoke & runtime test.
 * Installs either the local packed tarball OR a live published registry package
 * (`--from-registry dsh-token-stride@1.3.0 [--registry <url>]`) into a throwaway
 * temp DSH_HOME (never touches the user's real ~/.dsh or desktop profile), verifies
 * `--dump-config`, then dynamically imports the installed package and runs real
 * native runtime operations end-to-end.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const defaultWinCli = 'C:\\Users\\huangzc\\Softwares\\DeepSeek-Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
const dshCli = process.env.DSH_CLI ?? (existsSync(defaultWinCli) ? defaultWinCli : 'dsh')

const args = process.argv.slice(2)
const readFlag = (name) => {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}
const fromRegistry = readFlag('--from-registry')
const registryUrl = readFlag('--registry')
const allowFallback = args.includes('--allow-fallback')

const probe = spawnSync(`"${dshCli}" --version`, { encoding: 'utf8', shell: true })
if (probe.error || probe.status !== 0) {
  console.log(`test:dsh-e2e skipped (DSH CLI not found at "${dshCli}")`)
  process.exit(0)
}
console.log(`Using DSH CLI ${probe.stdout.trim()} (${dshCli})`)

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-stride-e2e-'))
const dshHome = join(tmpRoot, 'dsh-home')
const packDir = join(tmpRoot, 'pack')
const wsDir = join(tmpRoot, 'workspace')
const profileName = 'e2e-token-stride'
const env = { ...process.env, DSH_HOME: dshHome }

try {
  let installTarget
  if (fromRegistry) {
    installTarget = fromRegistry
    console.log(`Installing from registry: ${fromRegistry}${registryUrl ? ` (${registryUrl})` : ''}`)
  } else {
    const pack = spawnSync(`pnpm pack --pack-destination "${packDir}"`, {
      cwd: root,
      encoding: 'utf8',
      shell: true,
      env,
    })
    if (pack.error || pack.status !== 0) {
      throw new Error(`pnpm pack failed: ${pack.stderr || pack.stdout || pack.error?.message}`)
    }
    const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'))
    if (tarballs.length !== 1) {
      throw new Error(`Expected 1 tarball in ${packDir}, found ${tarballs.length}`)
    }
    installTarget = join(packDir, tarballs[0])
    console.log(`Packed tarball: ${tarballs[0]}`)
  }

  const registryFlag = registryUrl ? ` --registry="${registryUrl}"` : ''
  const add = spawnSync(`"${dshCli}" plugin --profile ${profileName} add "${installTarget}"${registryFlag}`, {
    cwd: tmpRoot,
    encoding: 'utf8',
    shell: true,
    env,
  })
  if (add.error || add.status !== 0) {
    throw new Error(`dsh plugin add failed:\n${add.stdout}\n${add.stderr}`)
  }
  console.log('dsh plugin add ok')

  const dump = spawnSync(`"${dshCli}" --profile ${profileName} --dump-config`, {
    cwd: tmpRoot,
    encoding: 'utf8',
    shell: true,
    env,
  })
  if (dump.error || dump.status !== 0) {
    throw new Error(`dsh --dump-config failed:\n${dump.stdout}\n${dump.stderr}`)
  }
  const configOut = `${dump.stdout}\n${dump.stderr}`
  if (!configOut.includes('dsh-token-stride') && !configOut.includes('token-stride')) {
    throw new Error(`dsh --dump-config output did not include token-stride:\n${configOut.slice(0, 1200)}`)
  }

  // Dynamically import the INSTALLED plugin from the isolated DSH profile and exercise it end-to-end.
  const installedEntry = join(dshHome, 'profiles', profileName, 'node_modules', 'dsh-token-stride', 'lib', 'index.js')
  if (!existsSync(installedEntry)) {
    throw new Error(`Installed plugin entrypoint missing: ${installedEntry}`)
  }
  const pluginMod = await import(pathToFileURL(installedEntry).href)
  const rt = pluginMod.loadStrideRuntime({ requireNative: !allowFallback })
  const info = rt.runtimeInfo()
  console.log(`Loaded runtime: backend=${info.backend} platform=${info.platform} abi=${info.abiVersion}`)
  if (!allowFallback && info.backend !== 'native') {
    throw new Error(`Expected native backend, got ${info.backend}`)
  }

  const sid = 'e2e-real-session'
  const testLog = [
    ...Array.from({ length: 160 }, (_, i) => `\x1b[32mtest\x1b[0m suite::ok_${i} ... ok`),
    'test suite::auth_fail ... FAILED',
    'test result: FAILED. 160 passed; 1 failed;',
  ].join('\n')
  const comp = rt.compactShell(sid, testLog, 1024)
  if (!comp.compacted || !comp.refId) throw new Error('compactShell failed to compact test log')
  const savedPct = ((comp.rawBytes - comp.compactedBytes) / comp.rawBytes) * 100
  if (savedPct < 70) throw new Error(`Expected >=70% compaction savings, got ${savedPct.toFixed(1)}%`)

  const crlfOut = rt.compactShell(sid, '第一行：测试\r\n第二行：通过\r\n', 4096)
  if (crlfOut.compacted || !crlfOut.text.includes('第一行：测试') || !crlfOut.text.includes('第二行：通过')) {
    throw new Error(`CRLF preservation failed: ${JSON.stringify(crlfOut)}`)
  }

  const fileText = Array.from({ length: 60 }, (_, i) => `export function fn_${i}(x: number): number { return x + ${i} }`).join('\n')
  rt.dedupRead(sid, 'src/a.ts:1:60', 'c1', fileText, [])
  const dedup = rt.dedupRead(sid, 'src/a.ts:1:60', 'c2', fileText, ['c1'])
  if (dedup.kind !== 'unchanged') throw new Error(`Expected unchanged dedup, got ${dedup.kind}`)

  const plan = rt.routeTools(
    'run cargo test',
    [
      { name: 'exit_plan_mode', description: 'exit plan' },
      { name: 'read', description: 'read file' },
      { name: 'ops_bash', description: 'run shell' },
      { name: 'jira_create_issue', description: 'create issue' },
    ],
    [],
  )
  if (!plan.allowTools.includes('exit_plan_mode') || !plan.hiddenTools.includes('jira_create_issue')) {
    throw new Error(`Unexpected route plan: ${JSON.stringify(plan)}`)
  }

  mkdirSync(join(wsDir, 'src'), { recursive: true })
  const targetFile = join(wsDir, 'src', 'hello.ts')
  writeFileSync(targetFile, 'export function greet(): string {\n  return "old"\n}\n', 'utf8')
  const outlines = await rt.outlineFiles(wsDir, ['src/hello.ts'])
  if (!outlines[0]?.ok || !outlines[0]?.outline?.revision) {
    throw new Error(`outlineFiles failed: ${JSON.stringify(outlines)}`)
  }
  const bread = await rt.batchRead(wsDir, [{ path: 'src/hello.ts', symbols: ['greet'] }], 8192)
  if (!bread.items[0]?.ok) throw new Error(`batchRead failed: ${JSON.stringify(bread)}`)
  const bedit = await rt.batchEdit(wsDir, false, [
    { path: 'src/hello.ts', oldText: '"old"', newText: '"new"', expectedRevision: outlines[0].outline.revision },
  ])
  if (!bedit.ok || bedit.effectState !== 'committed') throw new Error(`batchEdit failed: ${JSON.stringify(bedit)}`)
  if (!readFileSync(targetFile, 'utf8').includes('"new"')) throw new Error('batchEdit did not update file')

  rt.disposeSession(sid)
  rt.dispose()
  console.log(
    `test:dsh-e2e ok (backend=${info.backend}, shellSaved=${savedPct.toFixed(1)}%, dedup=unchanged, outline/batchRead/batchEdit verified)`,
  )
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}
