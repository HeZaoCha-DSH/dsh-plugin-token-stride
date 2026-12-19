#!/usr/bin/env node
/**
 * Build the napi-rs addon and copy it to native/<platform>-<arch>/stride_core.node.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const profile = args.includes('--debug') ? 'debug' : 'release'
const locked = !args.includes('--no-locked') && existsSync(join(root, 'Cargo.lock'))
const platformArch = `${process.platform}-${process.arch}`

const crateManifest = join(root, 'crates', 'stride-napi', 'Cargo.toml')
if (!existsSync(crateManifest)) {
  console.error(`build:native failed: missing ${crateManifest}`)
  process.exit(1)
}

const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(root, process.env.CARGO_TARGET_DIR)
  : join(root, 'target')

const cargoArgs = [
  'build',
  '--manifest-path',
  crateManifest,
  '--package',
  'stride-napi',
  ...(profile === 'release' ? ['--release'] : []),
  ...(locked ? ['--locked'] : []),
]

const cargo = process.env.CARGO ?? 'cargo'
const build = spawnSync(cargo, cargoArgs, { cwd: root, stdio: 'inherit' })
if (build.error !== undefined) {
  console.error(`build:native failed to start cargo: ${build.error.message}`)
  process.exit(1)
}
if (build.status !== 0) process.exit(build.status ?? 1)

const artifactByPlatform = {
  win32: 'stride_napi.dll',
  linux: 'libstride_napi.so',
  darwin: 'libstride_napi.dylib',
}
const artifactName = artifactByPlatform[process.platform]
if (artifactName === undefined) {
  console.error(`build:native failed: unsupported platform "${process.platform}"`)
  process.exit(1)
}

const builtPath = [artifactName, 'stride_napi.node']
  .map((name) => join(targetDir, profile, name))
  .filter((candidate) => existsSync(candidate))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]

if (!builtPath) {
  console.error(`build:native failed: compiled artifact not found in ${join(targetDir, profile)}`)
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
