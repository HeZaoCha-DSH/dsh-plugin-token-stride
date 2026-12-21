#!/usr/bin/env node
/**
 * Build the napi-rs addon and copy it to native/<platform>-<arch>/stride_core.node.
 * Supports optional `--target <rust-triple>` and `--xwin` (for Linux -> win32-x64 MSVC cross builds).
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TARGET_MAP = {
  'x86_64-unknown-linux-gnu': { platformArch: 'linux-x64', artifact: 'libstride_napi.so' },
  'aarch64-unknown-linux-gnu': { platformArch: 'linux-arm64', artifact: 'libstride_napi.so' },
  'x86_64-pc-windows-msvc': { platformArch: 'win32-x64', artifact: 'stride_napi.dll' },
  'aarch64-apple-darwin': { platformArch: 'darwin-arm64', artifact: 'libstride_napi.dylib' },
  'x86_64-apple-darwin': { platformArch: 'darwin-x64', artifact: 'libstride_napi.dylib' },
}

const HOST_ARTIFACT = {
  win32: 'stride_napi.dll',
  linux: 'libstride_napi.so',
  darwin: 'libstride_napi.dylib',
}

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const profile = args.includes('--debug') ? 'debug' : 'release'
const locked = !args.includes('--no-locked') && existsSync(join(root, 'Cargo.lock'))
const useXwin = args.includes('--xwin')

const targetFlagIdx = args.indexOf('--target')
const rustTarget = targetFlagIdx >= 0 ? args[targetFlagIdx + 1] : undefined
if (targetFlagIdx >= 0 && (!rustTarget || rustTarget.startsWith('--'))) {
  console.error('build:native failed: --target requires a Rust target triple')
  process.exit(1)
}

let platformArch = `${process.platform}-${process.arch}`
let artifactName = HOST_ARTIFACT[process.platform]
if (rustTarget) {
  const mapped = TARGET_MAP[rustTarget]
  if (!mapped) {
    console.error(`build:native failed: unsupported --target "${rustTarget}"`)
    process.exit(1)
  }
  platformArch = mapped.platformArch
  artifactName = mapped.artifact
}
if (artifactName === undefined) {
  console.error(`build:native failed: unsupported platform "${process.platform}"`)
  process.exit(1)
}

const crateManifest = join(root, 'crates', 'stride-napi', 'Cargo.toml')
if (!existsSync(crateManifest)) {
  console.error(`build:native failed: missing ${crateManifest}`)
  process.exit(1)
}

const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : join(root, 'target')

const cargoArgs = [
  ...(useXwin ? ['xwin'] : []),
  'build',
  '--manifest-path',
  crateManifest,
  '--package',
  'stride-napi',
  ...(useXwin ? ['--xwin-arch', 'x86_64'] : []),
  ...(rustTarget ? ['--target', rustTarget] : []),
  ...(profile === 'release' ? ['--release'] : []),
  ...(locked ? ['--locked'] : []),
]

const cargo = process.env.CARGO ?? 'cargo'
const env = useXwin ? { ...process.env, XWIN_ACCEPT_LICENSE: '1', XWIN_ARCH: 'x86_64' } : process.env
const build = spawnSync(cargo, cargoArgs, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env })
if (build.error !== undefined) {
  console.error(`build:native failed to start cargo: ${build.error.message}`)
  process.exit(1)
}
if (build.status !== 0) process.exit(build.status ?? 1)

const outDir = rustTarget ? join(targetDir, rustTarget, profile) : join(targetDir, profile)
const builtPath = [artifactName, 'stride_napi.node']
  .map((name) => join(outDir, name))
  .filter((candidate) => existsSync(candidate))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]

if (!builtPath) {
  console.error(`build:native failed: compiled artifact not found in ${outDir}`)
  process.exit(1)
}

const destinationDir = join(root, 'native', platformArch)
const destinationPath = join(destinationDir, 'stride_core.node')
const backupPath = `${destinationPath}.old`
mkdirSync(destinationDir, { recursive: true })
rmSync(backupPath, { force: true })
try {
  copyFileSync(builtPath, destinationPath)
} catch (err) {
  const code = err && typeof err === 'object' ? err.code : undefined
  if ((code === 'EBUSY' || code === 'EPERM') && existsSync(destinationPath)) {
    renameSync(destinationPath, backupPath)
    copyFileSync(builtPath, destinationPath)
  } else {
    throw err
  }
}

const bytes = statSync(destinationPath).size
if (bytes === 0) {
  console.error(`build:native failed: empty addon at ${destinationPath}`)
  process.exit(1)
}
console.log(`build:native ok -> native/${platformArch}/stride_core.node (${bytes} bytes)`)
