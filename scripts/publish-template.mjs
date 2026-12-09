#!/usr/bin/env node
// Maintainer helper (#935): after the npm publish, copy the template built from the release tag (the release asset
// vibase-template-<version>.tgz that `pnpm prepare-release` downloaded and verified) into the Deploy to Cloudflare
// template repository, commit and push.
// `pnpm publish-template <version> [--dry-run] [--from <release dir>] [--repo <url>]`. A person runs it; agents never do.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkTemplatePin, releaseDir, replaceContents, templateTarball, verifyListed } from './prepare-release-lib.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const dryRun = args.includes('--dry-run')
const fromFlag = flag('--from')
const repo = flag('--repo') ?? 'https://github.com/benocodes/deploy-vibase-to-cloudflare.git'
const version = args.find((a) => !a.startsWith('--'))

const fail = (msg) => {
  console.error(`publish-template: ${msg}`)
  process.exit(1)
}
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()

if (!version) fail('usage: pnpm publish-template <version> [--dry-run]')
const from = fromFlag ? resolve(fromFlag) : releaseDir(version)

// 1. The version is on npm: until it is, every button install fails at `npm install`.
const onNpm = spawnSync('npm', ['view', `@vibase/server-d1@${version}`, 'version'], { encoding: 'utf8' })
if (onNpm.status !== 0 || onNpm.stdout.trim() !== version)
  fail(`@vibase/server-d1@${version} is not on npm. Publish to npm first, then run this.`)

// 2. The template tarball of the release is there and matches SHA256SUMS, and pins exactly that version.
const work = mkdtempSync(join(tmpdir(), 'publish-template-'))
try {
  const tarball = templateTarball(version)
  const staged = join(work, 'template')
  try {
    verifyListed(from, tarball)
    mkdirSync(staged)
    execFileSync('tar', ['-xzf', join(from, tarball), '-C', staged])
    checkTemplatePin(staged, version)
  } catch (e) {
    fail(e.message)
  }

  // 3. Clone, replace the tracked contents with the whole template, commit.
  const clone = join(work, 'repo')
  execFileSync('git', ['clone', '--quiet', repo, clone], { stdio: 'inherit' })
  replaceContents(clone, staged)
  git(clone, 'add', '--all')
  if (!git(clone, 'status', '--porcelain')) {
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
