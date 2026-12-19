#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const requireNative = process.argv.includes('--require-native')
const currentPlatform = `${process.platform}-${process.arch}`

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (!pkg?.engines?.dsh || !String(pkg.engines.dsh).includes('0.3.')) {
  console.error(`package:check failed: engines.dsh must target 0.3.x, got ${String(pkg?.engines?.dsh)}`)
  process.exit(1)
}

for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
  const parsed = JSON.parse(readFileSync(join(root, localeFile), 'utf8'))
  const meta = parsed?.meta
  if (!meta?.title?.trim() || !meta?.description?.trim() || 'name' in meta) {
    console.error(`package:check failed: invalid meta in ${localeFile}`)
    process.exit(1)
  }
}

const result = spawnSync('pnpm pack --dry-run', { cwd: root, encoding: 'utf8', shell: true })
if (result.error || result.status !== 0) {
  console.error(result.stderr || result.stdout || result.error?.message)
  process.exit(result.status ?? 1)
}

const packedFiles = `${result.stdout}\n${result.stderr}`
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.length > 0)

const requiredEntries = [
  'lib/index.js',
  'lib/index.d.ts',
  'cordis.patch.yml',
  'locale/en.json',
  'locale/zh.json',
  'icon.svg',
  'package.json',
  ...(requireNative ? [`native/${currentPlatform}/stride_core.node`] : []),
]

for (const entry of requiredEntries) {
  if (!packedFiles.some((line) => line.endsWith(entry) || line.includes(entry))) {
    console.error(`package:check failed: missing required entry "${entry}"`)
    process.exit(1)
  }
}

for (const line of packedFiles) {
  for (const prefix of ['src/', 'crates/', 'target/', 'test/', 'bench/']) {
    if (line.startsWith(prefix) || line.includes(` ${prefix}`)) {
      console.error(`package:check failed: forbidden path "${line}" in pack output`)
      process.exit(1)
    }
  }
}

console.log(`package:check ok (${requiredEntries.length} required entries verified)`)
