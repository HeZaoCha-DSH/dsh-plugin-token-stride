#!/usr/bin/env node
/**
 * Unified dependency & CI supply-chain security gate for dsh-token-stride.
 * Checks:
 *  1. `pnpm audit --prod --audit-level=high` (production npm vulnerabilities)
 *  2. `cargo audit` (RustSec advisories for Cargo.lock; `--require-cargo-audit` fails if absent)
 *  3. `.cnb.yml` enforces pinned SHA-256 verification (`sha256sum -c -`) for external CI binaries
 *  4. Zero lifecycle install scripts (`preinstall`/`install`/`postinstall`) in production npm deps
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const requireCargoAudit = process.argv.includes('--require-cargo-audit')

const XWIN_SHA256 = '0f09f9df77889309550cf868f38172b3adc103f6509078c1130c145fc3016a85'
const CARGO_AUDIT_SHA256 = '4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811'

const errors = []

// 1. Verify .cnb.yml pins SHA-256 digests and runs sha256sum -c - before extraction
const cnbPath = join(root, '.cnb.yml')
if (!existsSync(cnbPath)) {
  errors.push('Missing .cnb.yml')
} else {
  const cnb = readFileSync(cnbPath, 'utf8')
  const xwinPinCount = cnb.split(`${XWIN_SHA256}  $TMP_XWIN/cargo-xwin.tar.gz`).length - 1
  const auditPinCount = cnb.split(`${CARGO_AUDIT_SHA256}  $TMP_AUDIT/cargo-audit.tgz`).length - 1
  if (xwinPinCount < 3) {
    errors.push(`.cnb.yml must pin cargo-xwin SHA-256 in all 3 pipelines (push/pull_request/tag_push), found ${xwinPinCount}`)
  }
  if (auditPinCount < 3) {
    errors.push(`.cnb.yml must pin cargo-audit SHA-256 in all 3 pipelines (push/pull_request/tag_push), found ${auditPinCount}`)
  }
  const shaCheckCount = cnb.split('sha256sum -c -').length - 1
  if (shaCheckCount < 6) {
    errors.push(`.cnb.yml must invoke "sha256sum -c -" for every downloaded CI binary (expected >= 6, found ${shaCheckCount})`)
  }
}

// 2. Ensure production npm dependencies have zero lifecycle install scripts
const prodList = spawnSync('pnpm list --prod --json --depth 5', { cwd: root, encoding: 'utf8', shell: true })
if (prodList.error || prodList.status !== 0) {
  errors.push(`pnpm list --prod failed: ${prodList.stderr || prodList.stdout || prodList.error?.message}`)
} else {
  const seenPaths = new Set()
  const walkDeps = (node) => {
    if (!node || typeof node !== 'object') return
    if (typeof node.path === 'string' && node.path !== root && !seenPaths.has(node.path)) {
      seenPaths.add(node.path)
      const manifestPath = join(node.path, 'package.json')
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const scripts = manifest?.scripts ?? {}
        for (const hook of ['preinstall', 'install', 'postinstall']) {
          if (typeof scripts[hook] === 'string' && scripts[hook].trim().length > 0) {
            errors.push(`Production dependency ${manifest.name}@${manifest.version} defines lifecycle script "${hook}"`)
          }
        }
      }
    }
    if (node.dependencies && typeof node.dependencies === 'object') {
      for (const child of Object.values(node.dependencies)) walkDeps(child)
    }
  }
  try {
    const parsed = JSON.parse(prodList.stdout)
    const roots = Array.isArray(parsed) ? parsed : [parsed]
    for (const r of roots) walkDeps(r)
  } catch (err) {
    errors.push(`Failed parsing pnpm list JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  console.log(`prod lifecycle script check: ${seenPaths.size} production package(s) scanned`)
}

// 3. pnpm audit --prod --audit-level=high
const npmAudit = spawnSync('pnpm audit --prod --audit-level=high', {
  cwd: root,
  stdio: ['ignore', 'inherit', 'inherit'],
  shell: true,
})
if (npmAudit.error || npmAudit.status !== 0) {
  errors.push(`pnpm audit --prod --audit-level=high failed (exit ${npmAudit.status ?? 'error'})`)
}

// 4. cargo audit (RustSec)
const cargoAuditProbe = spawnSync('cargo audit --version', {
  cwd: root,
  encoding: 'utf8',
  shell: true,
  stdio: ['ignore', 'pipe', 'pipe'],
})
if (cargoAuditProbe.error || cargoAuditProbe.status !== 0) {
  if (requireCargoAudit) {
    errors.push('cargo-audit is required (--require-cargo-audit) but not installed')
  } else {
    console.log('cargo audit skipped (cargo-audit not installed locally)')
  }
} else {
  const cargoAudit = spawnSync('cargo audit', {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: true,
  })
  if (cargoAudit.error || cargoAudit.status !== 0) {
    errors.push(`cargo audit failed (exit ${cargoAudit.status ?? 'error'})`)
  }
}

if (errors.length > 0) {
  console.error(`security:check failed (${errors.length} issue(s)):`)
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

console.log('security:check ok (CI SHA-256 pins, zero prod lifecycle scripts, pnpm audit, cargo audit verified)')
