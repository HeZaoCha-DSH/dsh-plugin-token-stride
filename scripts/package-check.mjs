#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const requireNative = process.argv.includes('--require-native')
const requireMultiNative = process.argv.includes('--require-multi-native')
const npmGlobal = process.argv.includes('--npm-global')
const currentPlatform = `${process.platform}-${process.arch}`
const MULTI_NATIVE_TARGETS = ['linux-x64', 'win32-x64', 'linux-arm64']

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const dshRange = String(pkg?.engines?.dsh ?? '')
if (!dshRange || (!dshRange.includes('0.3.') && !dshRange.includes('0.4.'))) {
  console.error(`package:check failed: engines.dsh must target 0.3.x/0.4.x, got ${dshRange}`)
  process.exit(1)
}

if (npmGlobal) {
  const semverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
  const checks = [
    ['name', typeof pkg.name === 'string' && pkg.name.trim().length > 0],
    ['version (semver)', typeof pkg.version === 'string' && semverRe.test(pkg.version)],
    ['description', typeof pkg.description === 'string' && pkg.description.trim().length > 0],
    ['license', typeof pkg.license === 'string' && pkg.license.trim().length > 0],
    ['repository.url', typeof pkg?.repository?.url === 'string' && pkg.repository.url.trim().length > 0],
    ['homepage', typeof pkg.homepage === 'string' && pkg.homepage.startsWith('https://')],
    ['bugs.url', typeof pkg?.bugs?.url === 'string' && pkg.bugs.url.startsWith('https://')],
    ['keywords', Array.isArray(pkg.keywords) && pkg.keywords.length > 0],
    ['publishConfig.access === "public"', pkg?.publishConfig?.access === 'public'],
    ['no hardcoded private publishConfig.registry', !('registry' in (pkg?.publishConfig ?? {}))],
  ]
  for (const [label, ok] of checks) {
    if (!ok) {
      console.error(`package:check --npm-global failed: ${label}`)
      process.exit(1)
    }
  }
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
  ...(npmGlobal ? ['README.md', 'LICENSE'] : []),
  ...(requireMultiNative
    ? MULTI_NATIVE_TARGETS.map((target) => `native/${target}/stride_core.node`)
    : requireNative
      ? [`native/${currentPlatform}/stride_core.node`]
      : []),
]

for (const entry of requiredEntries) {
  if (!packedFiles.some((line) => line.endsWith(entry) || line.includes(entry))) {
    console.error(`package:check failed: missing required entry "${entry}"`)
    process.exit(1)
  }
}

for (const line of packedFiles) {
  for (const prefix of ['src/', 'crates/', 'target/', 'test/', 'bench/', 'docs/']) {
    if (line.startsWith(prefix) || line.includes(` ${prefix}`)) {
      console.error(`package:check failed: forbidden path "${line}" in pack output`)
      process.exit(1)
    }
  }
}

console.log(`package:check ok (${requiredEntries.length} required entries verified${npmGlobal ? ', npm-global ready' : ''})`)
