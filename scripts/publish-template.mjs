#!/usr/bin/env node
// Maintainer helper (#935): after the npm publish, copy the staged template (packages/release/dist/template, from
// `pnpm release:build`) into the Deploy to Cloudflare template repository, commit and push.
// `pnpm publish-template <version> [--dry-run] [--from <dir>] [--repo <url>]`. A person runs it; agents never do.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkTemplatePin, replaceContents } from './prepare-release-lib.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const dryRun = args.includes('--dry-run')
const from = resolve(flag('--from') ?? 'packages/release/dist/template')
const repo = flag('--repo') ?? 'https://github.com/benocodes/deploy-vibase-to-cloudflare.git'
const version = args.find((a) => !a.startsWith('--'))

const fail = (msg) => {
  console.error(`publish-template: ${msg}`)
  process.exit(1)
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

if (!version) fail('usage: pnpm publish-template <version> [--dry-run]')

// 1. The version is on npm: until it is, every button install fails at `npm install`.
const onNpm = spawnSync('npm', ['view', `@vibase/server-d1@${version}`, 'version'], { encoding: 'utf8' })
if (onNpm.status !== 0 || onNpm.stdout.trim() !== version)
  fail(`@vibase/server-d1@${version} is not on npm. Publish to npm first, then run this.`)

// 2. The staged template pins exactly that version.
try {
  checkTemplatePin(from, version)
} catch (e) {
  fail(e.message)
}

// 3. Clone, replace the tracked contents with the whole staged template, commit.
const work = mkdtempSync(join(tmpdir(), 'publish-template-'))
try {
  const clone = join(work, 'repo')
  execFileSync('git', ['clone', '--quiet', repo, clone], { stdio: 'inherit' })
  replaceContents(clone, from)
  git(clone, 'add', '--all')
  const staged = git(clone, 'status', '--porcelain')
  if (!staged) {
    console.log(`The template repository already holds ${version}: nothing to commit.`)
    process.exit(0)
  }
  console.log(git(clone, 'diff', '--cached', '--stat'))
  if (dryRun) {
    spawnSync('git', ['--no-pager', 'diff', '--cached'], { cwd: clone, stdio: 'inherit' })
    console.log('--dry-run: nothing committed or pushed')
    process.exit(0)
  }
  git(clone, 'commit', '--quiet', '-m', `chore: vibase ${version}`)
  execFileSync('git', ['push', 'origin', 'HEAD'], { cwd: clone, stdio: 'inherit' })
  console.log(`Pushed chore: vibase ${version} to ${repo}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
