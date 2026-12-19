#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const errors = []

const requiredDocs = [
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'docs/guide.md',
  'docs/tools.md',
  'docs/architecture-and-security.md',
  'docs/release-process.md',
]

const forbiddenPublicPatterns = [
  'Harness-Agent/secrets',
  'npm.cnb.cool/he.zaocha/Harness-Agent/Plugins',
]

// 1. Required documentation files exist and are non-empty
const docContents = new Map()
for (const rel of requiredDocs) {
  const full = join(root, rel)
  if (!existsSync(full) || !statSync(full).isFile()) {
    errors.push(`Missing required documentation file: ${rel}`)
    continue
  }
  const text = readFileSync(full, 'utf8')
  if (text.trim().length < 50) {
    errors.push(`Documentation file is empty or unexpectedly short: ${rel}`)
    continue
  }
  docContents.set(rel, text)
}

// 2. CHANGELOG.md contains section matching package.json version
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const changelog = docContents.get('CHANGELOG.md') ?? ''
const versionHeader = `## [${pkg.version}]`
if (!changelog.includes(versionHeader)) {
  errors.push(`CHANGELOG.md is missing header "${versionHeader}" for package.json version ${pkg.version}`)
}

// 3. Validate markdown links & enforce zero relative links in npm-rendered READMEs
const linkRe = /\[[^\]]*\]\(([^)]+)\)/g
const npmReadmes = new Set(['README.md', 'README.en.md'])
for (const [rel, rawText] of docContents) {
  const stripped = rawText.replace(/```[\s\S]*?```/g, '')
  const baseDir = dirname(join(root, rel))
  for (const match of stripped.matchAll(linkRe)) {
    const rawTarget = (match[1] ?? '').trim().split(/\s+/)[0] ?? ''
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:')
    ) {
      continue
    }
    if (npmReadmes.has(rel)) {
      errors.push(`Relative link is forbidden in ${rel} (breaks on npmjs.org): "${rawTarget}"`)
      continue
    }
    const targetPath = rawTarget.split('#')[0]?.split('?')[0] ?? ''
    if (!targetPath) continue
    const resolved = resolve(baseDir, targetPath)
    if (!existsSync(resolved)) {
      errors.push(`Broken relative link in ${rel}: "${rawTarget}" (resolved to ${resolved})`)
    }
  }
}

// 4. Public-hygiene check: no internal secret/mirror URLs in any tracked doc
for (const [rel, rawText] of docContents) {
  for (const pattern of forbiddenPublicPatterns) {
    if (rawText.includes(pattern)) {
      errors.push(`Forbidden internal reference "${pattern}" found in ${rel}`)
    }
  }
}

// 5. Verify all registered stride_* tools in src/plugin.ts appear in README.md, README.en.md, and docs/tools.md
const pluginSrc = readFileSync(join(root, 'src/plugin.ts'), 'utf8')
const toolNames = [...new Set([...pluginSrc.matchAll(/name:\s*'(stride_[a-z0-9_]+)'/g)].map((m) => m[1]))]
if (toolNames.length === 0) {
  errors.push('Failed to extract any stride_* tool names from src/plugin.ts')
}
const readmeZh = docContents.get('README.md') ?? ''
const readmeEn = docContents.get('README.en.md') ?? ''
const toolsDoc = docContents.get('docs/tools.md') ?? ''
for (const tool of toolNames) {
  if (!readmeZh.includes(tool)) errors.push(`Tool "${tool}" is missing from README.md`)
  if (!readmeEn.includes(tool)) errors.push(`Tool "${tool}" is missing from README.en.md`)
  if (!toolsDoc.includes(tool)) errors.push(`Tool "${tool}" is missing from docs/tools.md`)
}

// 6. Verify all config keys from src/config.ts appear in README.md, README.en.md, and docs/guide.md
const configSrc = readFileSync(join(root, 'src/config.ts'), 'utf8')
const ifaceMatch = configSrc.match(/export interface Config\s*\{([\s\S]*?)\}/)
const configKeys = ifaceMatch
  ? [...ifaceMatch[1].matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1])
  : []
if (configKeys.length === 0) {
  errors.push('Failed to extract config keys from src/config.ts')
}
const guideDoc = docContents.get('docs/guide.md') ?? ''
for (const key of configKeys) {
  if (!readmeZh.includes(key)) errors.push(`Config key "${key}" is missing from README.md`)
  if (!readmeEn.includes(key)) errors.push(`Config key "${key}" is missing from README.en.md`)
  if (!guideDoc.includes(key)) errors.push(`Config key "${key}" is missing from docs/guide.md`)
}

if (errors.length > 0) {
  console.error(`docs:check failed (${errors.length} issue(s)):`)
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

console.log(
  `docs:check ok (${requiredDocs.length} docs, version ${pkg.version}, ${toolNames.length} tools, ${configKeys.length} config keys, public hygiene verified)`,
)
