// [[DX961]] group 5 ([[DX956]] D9): `init` in a Vibase folder (a fresh clone) sets this machine up: it hands over to the folder's copy, refuses an init-shape record, writes the empty machine secrets
// file when there are none, and checks that the instance is reachable. Safe to run again.
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runInit } from './init.js'
import { captureHealthBody, cleanup, makeWorld, stagedPackage, type World, type WorldOptions } from './test-kit.js'

afterEach(() => cleanup())

let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)
const healthOf = (w: World) => () =>
  new Response(
    JSON.stringify({ ...HEALTH, version: JSON.parse(readFileSync(join(w.pkg.dir, 'release.json'), 'utf8')).version }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )

/** A clone: `vibase.json` and a `package.json` pin, no `node_modules`; the folder's copy resolves to `installed` once the fake install ran. */
function clone(o: WorldOptions & { installedAs?: 'self' | 'other'; lock?: string } = {}) {
  const other = stagedPackage().dir
  let installed = o.installedAs !== undefined
  const w: World = makeWorld({
    ...o,
    folderPackage: () =>
      installed ? (o.installedAs === 'other' || o.installedAs === undefined ? other : w.pkg.dir) : null,
    spawn: (command, args, cwd) => {
      if (command !== process.execPath) installed = true
      return o.spawn?.(command, args, cwd) ?? { status: 0 }
    },
  })
  writeFileSync(join(w.folder, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': '0.5.0' } }))
  if (o.lock) writeFileSync(join(w.folder, o.lock), '')
  return { w, other }
}

describe('5. the second machine (D9)', () => {
  it('another copy hands over to the folder’s copy with the same arguments', async () => {
    const { w, other } = clone({ installedAs: 'other' })
    w.deps.spawn = (command, args, opts) => (w.spawned.push({ command, args, cwd: opts.cwd }), { status: 7 })
    expect(await runInit(['--secrets-file', '/x/y.env'], w.deps)).toBe(7)
    expect(w.spawned).toEqual([
      {
        command: process.execPath,
        args: [join(other, 'cli', 'server.js'), 'init', '--secrets-file', '/x/y.env'],
        cwd: w.folder,
      },
    ])
  })
  it('not installed: the install runs first (the lockfile’s manager), then the hand-over', async () => {
    const { w, other } = clone({ lock: 'pnpm-lock.yaml', processEnv: { npm_config_user_agent: 'npm/10.0.0 node/v22' } })
    // the fake install makes the folder's copy resolve to another path: the hand-over follows
    let installed = false
    w.deps.folderPackageDir = () => (installed ? other : null)
    w.deps.spawn = (command, args, opts) => {
      w.spawned.push({ command, args, cwd: opts.cwd })
      if (command === 'pnpm') installed = true
      return { status: 0 }
    }
    expect(await runInit([], w.deps)).toBe(0)
    expect(w.spawned.map((s) => [s.command, s.args[0]])).toEqual([
      ['pnpm', 'install'],
      [process.execPath, join(other, 'cli', 'server.js')],
    ])
  })
  it('a failed install stops with exit 3 and no hand-over; an install that leaves nothing installed is refused', async () => {
    const failed = clone({ spawn: () => ({ status: 1 }) })
    expect(await runInit([], failed.w.deps)).toBe(3)
    expect(failed.w.spawned).toHaveLength(1)
    const empty = clone()
    empty.w.deps.folderPackageDir = () => null
    expect(await runInit([], empty.w.deps)).toBe(2)
    expect(empty.w.err.join('\n')).toMatch(/still not installed/)
  })
  it('an init-shape vibase.json is refused as not set up yet, with nothing written', async () => {
    const { w } = clone({
      installedAs: 'self',
      settings: { env: 'demo', stage: 'init', api_host: 'api.demo.invalid', auth: 'none' },
      secretsMode: null,
    })
    expect(await runInit([], w.deps)).toBe(2)
    expect(w.err.join('\n')).toMatch(/not set up yet: run setup on the machine that ran init/)
    expect(existsSync(w.secretsPath)).toBe(false)
    expect(w.fetchUrls).toEqual([])
  })
  it('no secrets file anywhere and no Cloudflare values in the environment: the empty file at mode 600, a stop, and nothing else', async () => {
    const { w } = clone({ installedAs: 'self', secretsMode: null })
    expect(await runInit([], w.deps)).toBe(2)
    expect(readFileSync(w.secretsPath, 'utf8')).toMatch(/^CLOUDFLARE_ACCOUNT_ID=$\n^CLOUDFLARE_API_TOKEN=$/m)
    expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(w.secretsPath, 'utf8')).not.toMatch(/AUTH_SECRET|CREDENTIALS_KEY/)
    expect(w.out.join('\n')).toContain(`fill in ${w.secretsPath}, then run npx vibase-server init again`)
    expect(w.fetchUrls).toEqual([])
    // run again: the file now exists, is never overwritten, and its empty values are the status check's refusal
    const before = readFileSync(w.secretsPath, 'utf8')
    expect(await runInit([], w.deps)).toBe(2)
    expect(readFileSync(w.secretsPath, 'utf8')).toBe(before)
    expect(w.err.join('\n')).toMatch(/CLOUDFLARE_ACCOUNT_ID is not set/)
  })
  it('empty state: there is no instances/ directory at all, and the file creates it', async () => {
    const { w } = clone({ installedAs: 'self', secretsMode: null })
    rmSync(join(w.config, 'vibase'), { recursive: true, force: true })
    expect(existsSync(join(w.config, 'vibase'))).toBe(false)
    expect(await runInit([], w.deps)).toBe(2)
    expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
  })
  it('the folder’s .env counts as the secrets: no machine file is written', async () => {
    const { w } = clone({ installedAs: 'self', secretsMode: null })
    writeFileSync(join(w.folder, '.env'), 'CLOUDFLARE_ACCOUNT_ID=a-acct\nCLOUDFLARE_API_TOKEN=a-token-0000\n', {
      mode: 0o600,
    })
    w.deps.fetch = (async () => healthOf(w)()) as typeof fetch
    expect(await runInit([], w.deps), w.all()).toBe(0)
    expect(existsSync(w.secretsPath)).toBe(false)
  })
  it('Cloudflare values in the process environment alone are enough: the checks run, no file is written', async () => {
    const { w } = clone({
      installedAs: 'self',
      secretsMode: null,
      processEnv: { CLOUDFLARE_ACCOUNT_ID: 'a-acct', CLOUDFLARE_API_TOKEN: 'a-token-0000' },
    })
    w.deps.fetch = (async () => healthOf(w)()) as typeof fetch
    expect(await runInit([], w.deps), w.all()).toBe(0)
    expect(existsSync(w.secretsPath)).toBe(false)
    expect(w.wrangler.length).toBeGreaterThan(0)
  })
  it('an instance that is reachable at this release: exit 0, the status reads are the only calls, and a second run does the same', async () => {
    const { w } = clone({ installedAs: 'self', health: undefined })
    w.deps.fetch = (async (u: string) => (w.fetchUrls.push(String(u)), healthOf(w)())) as typeof fetch
    expect(await runInit([], w.deps), w.all()).toBe(0)
    // status's reads: `/health`, and [[OPS960]]'s one read of the Worker's settings through the Cloudflare API (the drift line).
    expect(w.fetchUrls.filter((u) => !/\/workers\/scripts\/[^/]+\/settings$/.test(u))).toEqual([
      'https://api.demo.invalid/health',
    ])
    expect(w.out.join('\n')).toMatch(/this machine reaches demo/)
    expect(w.spawned).toEqual([])
    expect(await runInit([], w.deps)).toBe(0)
  })
  it('an unreachable instance is a refusal, exit 2, with status’s words', async () => {
    const { w } = clone({ installedAs: 'self' })
    w.deps.fetch = (async () => {
      throw new Error('connect ECONNREFUSED')
    }) as typeof fetch
    expect(await runInit([], w.deps)).toBe(2)
    expect(w.err.join('\n')).toMatch(/cannot reach https:\/\/api\.demo\.invalid\/health/)
  })
  it('a Vibase folder takes no instance flags', async () => {
    const { w } = clone({ installedAs: 'self' })
    expect(await runInit(['--env', 'demo'], w.deps)).toBe(2)
    expect(w.err.join('\n')).toMatch(/already an instance folder/)
    expect(w.spawned).toEqual([])
  })
})
