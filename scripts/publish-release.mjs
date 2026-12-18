#!/usr/bin/env node
// Maintainer helper: after `pnpm prepare-release` has downloaded and verified a release, publish it. Checks the
// checksums, logs in to npm if needed, publishes the six packages in order (skipping any already on npm), waits for
// the registry to show them (it scans a new version for a few minutes), publishes the draft GitHub Release, then runs
// `pnpm publish-template`.
// `pnpm publish-release <version> [--dry-run] [--no-wait] [--skip-template] [--from <release dir>]`. A person runs it; agents never do.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { publishLines, releaseDir, verifyListed } from './prepare-release-lib.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const fromFlag = flag('--from')
const dryRun = args.includes('--dry-run')
const noWait = args.includes('--no-wait')
const skipTemplate = args.includes('--skip-template')
const version = args.find((a) => !a.startsWith('--'))
const POLL_MS = Number(process.env.VIBASE_NPM_POLL_MS ?? 15_000)
const WAIT_MS = Number(process.env.VIBASE_NPM_WAIT_MS ?? 20 * 60_000)

const fail = (msg) => {
  console.error(`publish-release: ${msg}`)
  process.exit(1)
}
const step = (msg) => console.log(`\n==> ${msg}`)
const sh = (cmd, a, opts = {}) => spawnSync(cmd, a, { encoding: 'utf8', ...opts })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!version) fail('usage: pnpm publish-release <version> [--dry-run] [--no-wait] [--skip-template]')
const dir = fromFlag ? resolve(fromFlag) : releaseDir(version)
const tag = `v${version}`
// The order of `publishLines`: the server depends on the CLI, so the CLI is on npm first.
const NAMES = ['sdk', 'automation', 'connector', 'connector-sandbox', 'cli', 'server-d1']
const npmName = (n) => `@vibase/${n}`
const onNpm = (n) => {
  const r = sh('npm', ['view', `${npmName(n)}@${version}`, 'version'])
  return r.status === 0 && r.stdout.trim() === version
}

// 1. The downloaded release is intact.
step(`Checking ${dir}`)
try {
  for (const n of NAMES) verifyListed(dir, `vibase-${n}-${version}.tgz`)
} catch (e) {
  fail(`${e.message}. Run \`pnpm prepare-release\` first.`)
}
console.log('checksums OK')

// 2. The GitHub Release for the tag exists (a draft is expected).
const rel = sh('gh', ['release', 'view', tag, '--json', 'isDraft', '-q', '.isDraft'])
if (rel.status !== 0) fail(`no GitHub Release for ${tag}: run \`pnpm prepare-release\` first.`)
const isDraft = rel.stdout.trim() === 'true'
console.log(isDraft ? `${tag} is a draft release` : `${tag} is already published`)

if (dryRun) {
  step('Dry run: would do')
  for (const l of publishLines(version)) console.log(`  (in ${dir}) ${l}   [skipped if already on npm]`)
  console.log(`  wait up to ${WAIT_MS / 60_000} min for the registry to show all six`)
  if (isDraft) console.log(`  gh release edit ${tag} --draft=false`)
  if (!skipTemplate) console.log(`  pnpm publish-template ${version}`)
  process.exit(0)
}

// 3. npm login.
step('npm login')
if (sh('npm', ['whoami']).status !== 0) {
  console.log('Not logged in to npm: running `npm login`.')
  if (sh('npm', ['login'], { stdio: 'inherit' }).status !== 0) fail('npm login failed')
}
console.log(`logged in as ${sh('npm', ['whoami']).stdout.trim()}`)

// 4. Publish in order, skipping what the registry already shows.
step('Publishing to npm')
const lines = publishLines(version)
NAMES.forEach((n, i) => {
  if (onNpm(n)) return console.log(`${npmName(n)}@${version} is already on npm: skipped`)
  console.log(`$ ${lines[i]}`)
  const [cmd, ...a] = lines[i].split(' ')
  if (sh(cmd, a, { cwd: dir, stdio: 'inherit' }).status !== 0)
    fail(`${lines[i]} failed. Fix it and rerun: packages already published are skipped.`)
})

// 5. The registry takes a few minutes to show a new version.
if (noWait) {
  console.log('\nPublished. --no-wait: rerun this command later to finish (draft release, template).')
  process.exit(0)
}
step('Waiting for the registry to show all six (it scans new versions; usually about 5 minutes)')
const started = Date.now()
let missing = NAMES
while (true) {
  missing = missing.filter((n) => !onNpm(n))
  if (missing.length === 0) break
  if (Date.now() - started > WAIT_MS)
    fail(
      `still not on npm after ${WAIT_MS / 60_000} min: ${missing.map(npmName).join(', ')}. Rerun this command to keep waiting.`,
    )
  console.log(`  ${Math.round((Date.now() - started) / 1000)}s: waiting for ${missing.map(npmName).join(', ')}`)
  await sleep(POLL_MS)
}
console.log('all six are on npm')

// 6. The GitHub Release.
if (isDraft) {
  step(`Publishing the draft release ${tag}`)
  if (sh('gh', ['release', 'edit', tag, '--draft=false'], { stdio: 'inherit' }).status !== 0)
    fail(`gh release edit ${tag} --draft=false failed; run it by hand`)
}

// 7. The Deploy-button template, after a look at the diff.
if (skipTemplate) process.exit(0)
step('Deploy to Cloudflare template: diff')
if (sh('pnpm', ['publish-template', version, '--dry-run'], { stdio: 'inherit' }).status !== 0)
  fail(`publish-template --dry-run failed; fix it and run \`pnpm publish-template ${version}\``)
const rl = createInterface({ input: process.stdin, output: process.stdout })
const answer = (await rl.question('\nPush this to the template repository? [y/N] ')).trim().toLowerCase()
rl.close()
if (answer !== 'y') {
  console.log(`Not pushed. Run \`pnpm publish-template ${version}\` when ready.`)
  process.exit(0)
}
if (sh('pnpm', ['publish-template', version], { stdio: 'inherit' }).status !== 0) fail('publish-template failed')
console.log(`\nReleased ${version}.`)
