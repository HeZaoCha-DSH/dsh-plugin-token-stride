#!/usr/bin/env node
/**
 * Real local DeepSeek Harness CLI (`dsh`) isolated profile smoke test.
 * Packs `dsh-token-stride`, installs it into a throwaway profile inside a temp DSH_HOME
 * (never touches the user's real ~/.dsh or desktop profile), and verifies `--dump-config`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const defaultWinCli = 'C:\\Users\\huangzc\\Softwares\\DeepSeek-Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
const dshCli = process.env.DSH_CLI ?? (existsSync(defaultWinCli) ? defaultWinCli : 'dsh')

const probe = spawnSync(`"${dshCli}" --version`, { encoding: 'utf8', shell: true })
if (probe.error || probe.status !== 0) {
  console.log(`test:dsh-e2e skipped (DSH CLI not found at "${dshCli}")`)
  process.exit(0)
}
console.log(`Using DSH CLI ${probe.stdout.trim()} (${dshCli})`)

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-stride-e2e-'))
const dshHome = join(tmpRoot, 'dsh-home')
const packDir = join(tmpRoot, 'pack')
const profileName = 'e2e-token-stride'
const env = { ...process.env, DSH_HOME: dshHome }

try {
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
  const tarballPath = join(packDir, tarballs[0])
  console.log(`Packed tarball: ${tarballs[0]}`)

  const add = spawnSync(`"${dshCli}" plugin --profile ${profileName} add "${tarballPath}"`, {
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
  console.log('test:dsh-e2e ok (real DSH profile installed and composed dsh-token-stride cleanly)')
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}
