#!/usr/bin/env node
// Maintainer helper: tag the release, wait for release.yml, download and verify the tarballs.
// `pnpm prepare-release [--dry-run]`. Publishing to npm stays a person's step (packages/release/README.md).
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  publishLines,
  releaseDir,
  releaseVersion,
  templateLines,
  templateTarball,
  verifyListed,
} from './prepare-release-lib.mjs'

const dryRun = process.argv.includes('--dry-run')
const outRoot = process.env.VIBASE_RELEASES_DIR ?? join(homedir(), 'code', 'vibase-releases')
const REPO = 'vibase-ai/crm'

const out = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} failed`)
}
const fail = (msg) => {
  console.error(`prepare-release: ${msg}`)
  process.exit(1)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// GitHub answers with a passing 5xx now and then. The tag is already pushed by then, so a rerun would refuse: retry
// each read here, and if it keeps failing, say how to finish by hand.
const RETRY_WAITS_S = [5, 15, 30, 60]
const retrying = async (cmd, args, byHand, giveUp = () => undefined) => {
  for (let i = 0; ; i++) {
    const r = spawnSync(cmd, args, { stdio: 'inherit' })
    if (r.status === 0) return
    const final = giveUp()
    if (final) fail(final)
    if (i === RETRY_WAITS_S.length)
      fail(`${cmd} ${args.join(' ')} failed ${i + 1} times. The tag is pushed: finish by hand.\n${byHand}`)
    console.error(`prepare-release: ${cmd} failed; trying again in ${RETRY_WAITS_S[i]}s`)
    await sleep(RETRY_WAITS_S[i] * 1000)
  }
}

let version
try {
  version = releaseVersion('.')
} catch (e) {
  fail(e.message)
}
const tag = `v${version}`

// Preconditions: the Version Packages PR is merged, and HEAD is exactly origin/main.
if (out('git', ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') fail('run this on main')
if (out('git', ['status', '--porcelain'])) fail('the working tree is not clean')
run('git', ['fetch', '--quiet', 'origin', 'main', '--tags'])
const head = out('git', ['rev-parse', 'HEAD'])
if (head !== out('git', ['rev-parse', 'origin/main'])) fail('main is not equal to origin/main: git pull first')
// Tag the commit that set this version (the merged Version Packages PR), never just HEAD: a later commit would
// ship under this version while its changeset waits for the next one.
const releaseCommit = out('git', [
  'log',
  '-1',
  '--format=%H',
  `-G"version": "${version.replaceAll('.', '\\.')}"`,
  '--',
  'packages/cli/package.json',
])
if (!releaseCommit) fail(`no commit sets version ${version}`)
const later = out('git', ['log', '--format=  %h %s', `${releaseCommit}..${head}`])
if (out('git', ['tag', '--list', tag])) fail(`tag ${tag} already exists`)
if (out('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])) fail(`tag ${tag} already exists on origin`)

const dest = releaseDir(version, outRoot)
if (existsSync(dest) && readdirSync(dest).length) fail(`${dest} already exists and is not empty`)

console.log(`Release ${tag} at ${releaseCommit.slice(0, 7)}; tarballs go to ${dest}`)
if (later) console.log(`Not in this release (landed after the version was set):\n${later}`)
if (dryRun) {
  console.log('--dry-run: checks passed, nothing tagged')
  process.exit(0)
}

run('git', ['tag', tag, releaseCommit])
run('git', ['push', 'origin', tag])

// Find the release.yml run this tag started, then wait for it. A failed `gh run list` is just one more empty poll.
const listRuns = (args) => {
  try {
    return JSON.parse(out('gh', args))
  } catch {
    return []
  }
}
let runId
for (let i = 0; i < 30 && !runId; i++) {
  const runs = listRuns([
    'run',
    'list',
    '-R',
    REPO,
    '--workflow',
    'release.yml',
    '--branch',
    tag,
    '--json',
    'databaseId,headSha',
    '--limit',
    '5',
  ])
  runId = runs.find((r) => r.headSha === releaseCommit)?.databaseId
  if (!runId) await sleep(5000)
}
if (!runId) fail(`no release.yml run appeared for ${tag}; check the Actions tab`)
console.log(`Waiting for release.yml run ${runId} (https://github.com/${REPO}/actions/runs/${runId})`)
const runUrl = `https://github.com/${REPO}/actions/runs/${runId}`
const download = ['release', 'download', tag, '-R', REPO, '--dir', dest, '--clobber']
const byHand = [
  `  check that the run succeeded: ${runUrl}`,
  `  gh ${download.join(' ')}`,
  `  cd ${dest} && shasum -a 256 -c SHA256SUMS`,
].join('\n')
// `watch --exit-status` also exits non-zero when the run itself failed: that is final, not worth a retry.
const runFailed = () => {
  try {
    const { status, conclusion } = JSON.parse(
      out('gh', ['run', 'view', String(runId), '-R', REPO, '--json', 'status,conclusion']),
    )
    return status === 'completed' && conclusion !== 'success'
      ? `the release run ended in ${conclusion}: ${runUrl}`
      : undefined
  } catch {
    return undefined
  }
}
mkdirSync(dest, { recursive: true })
await retrying(
  'gh',
  ['run', 'watch', String(runId), '-R', REPO, '--exit-status', '--interval', '20'],
  byHand,
  runFailed,
)
await retrying('gh', download, byHand)
run('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: dest })
// The template tarball is a release asset too: it must be there and listed, or publish-template has nothing to read.
try {
  verifyListed(dest, templateTarball(version))
} catch (e) {
  fail(e.message)
}

console.log(`\nVerified. Publish from ${dest}:`)
for (const line of publishLines(version)) console.log(`  ${line}`)
console.log('then publish the draft GitHub Release.')
console.log(
  `Or do all of it, waiting for npm in between: pnpm publish-release ${version}  (add --dry-run to see the steps)`,
)
console.log()
for (const line of templateLines(version)) console.log(line)
