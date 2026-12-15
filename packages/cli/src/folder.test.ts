import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeInstance, json, rig } from './test/harness.js'

// [[DX957]]: the client CLI inside an instance folder (`vibase.json`), through `run` with `deps.cwd` pinned to a temp folder.

const HOST = 'crm.example.com'
const ORIGIN = `https://${HOST}`
const OTHER = 'https://other.example.com'
const K = (n: string) => ['vk', n.repeat(30)].join('_')

const rigs: ReturnType<typeof rig>[] = []
afterEach(() => {
  while (rigs.length) rigs.pop()!.dispose()
})
const setup = () => {
  const inst = fakeInstance({
    routes: (req) =>
      new URL(req.url).pathname === '/meta/v1/me' ? json({ principal: { id: 'p1', kind: 'agent' } }) : undefined,
  })
  const r = rig({ fetch: inst.fetch })
  rigs.push(r)
  return r
}
type R = ReturnType<typeof rig>
const folder = (r: R, name: string, file?: unknown, raw?: string) => {
  const dir = join(r.dir, name)
  mkdirSync(dir, { recursive: true })
  if (file !== undefined || raw !== undefined) writeFileSync(join(dir, 'vibase.json'), raw ?? JSON.stringify(file))
  return dir
}
const FULL = { worker: 'vb-x', api_host: HOST, env: 'work' }
/** A config file holding api-key profiles: `[name, server, key]`. */
const profiles = (r: R, list: [string, string, string][], def?: string) => {
  mkdirSync(join(r.dir, 'vibase'), { recursive: true })
  writeFileSync(
    r.configFile,
    JSON.stringify({
      version: 1,
      ...(def ? { default_profile: def } : {}),
      profiles: Object.fromEntries(list.map(([n, server, api_key]) => [n, { kind: 'api_key', server, api_key }])),
    }),
  )
  chmodSync(r.configFile, 0o600)
}
const authed = (r: R) => r.seen.filter((s) => s.headers.authorization)
const err = (stderr: string) => JSON.parse(stderr).error as { code: string; message: string }
const list = (r: R, cwd: string, argv: string[] = ['widgets', 'list'], env: Record<string, string> = {}) =>
  r.run(argv, { cwd, env })
const usedKey = (r: R) => authed(r).map((s) => `${new URL(s.url).origin} ${s.headers.authorization}`)

describe('1. folder lookup (D1)', () => {
  it('finds the file in cwd, in a parent, and nearest wins', async () => {
    const r = setup()
    profiles(r, [['work', ORIGIN, K('a')]])
    const dir = folder(r, 'f', FULL)
    expect((await list(r, dir)).code).toBe(1)
    expect(usedKey(r)[0]).toBe(`${ORIGIN} Bearer ${K('a')}`)
    const child = join(dir, 'a', 'b')
    mkdirSync(child, { recursive: true })
    r.seen.length = 0
    await list(r, child)
    expect(new URL(authed(r)[0]!.url).origin).toBe(ORIGIN)
    // a nearer file wins over the farther one
    writeFileSync(join(dir, 'a', 'vibase.json'), JSON.stringify({ api_host: 'other.example.com' }))
    profiles(r, [
      ['work', ORIGIN, K('a')],
      ['o', OTHER, K('b')],
    ])
    r.seen.length = 0
    await list(r, child)
    expect(usedKey(r)[0]).toBe(`${OTHER} Bearer ${K('b')}`)
  })
  it('no file up to the root means today: the default profile', async () => {
    const r = setup()
    profiles(r, [['default', OTHER, K('b')]], 'default')
    await list(r, r.dir)
    expect(usedKey(r)[0]).toBe(`${OTHER} Bearer ${K('b')}`)
  })
})

describe('2. rung placement (D2)', () => {
  const BROKEN = { raw: '{ not json' }
  const cases: [string, string[], Record<string, string>, string][] = [
    ['--server', ['--server', OTHER], { VIBASE_API_KEY: K('o') }, 'o'],
    ['VIBASE_SERVER', [], { VIBASE_SERVER: OTHER, VIBASE_API_KEY: K('o') }, 'o'],
    ['--profile', ['--profile', 'o'], {}, 'o'],
    ['VIBASE_PROFILE', [], { VIBASE_PROFILE: 'o' }, 'o'],
  ]
  for (const [label, flags, env, key] of cases) {
    it(`${label} beats the folder, and a broken vibase.json is not read`, async () => {
      const r = setup()
      profiles(
        r,
        [
          ['work', ORIGIN, K('a')],
          ['o', OTHER, K(key)],
        ],
        'work',
      )
      const good = folder(r, 'good', FULL)
      await list(r, good, ['widgets', 'list', ...flags], env)
      expect(usedKey(r)[0]).toBe(`${OTHER} Bearer ${K(key)}`)
      r.seen.length = 0
      const bad = folder(r, 'bad', undefined, BROKEN.raw)
      const res = await list(r, bad, ['widgets', 'list', ...flags], env)
      expect(res.code).toBe(1)
      expect(usedKey(r)[0]).toBe(`${OTHER} Bearer ${K(key)}`)
    })
  }
  it('the folder beats the default profile pointing at another server', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['hq', OTHER, K('b')],
        ['work', ORIGIN, K('a')],
      ],
      'hq',
    )
    await list(r, folder(r, 'f', FULL))
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('a')}`])
  })
})

// [[AGT1045]] premise (D8): the deploy tooling runs the CLI inside the instance folder with `--server <origin>` and the run's minted key in `VIBASE_API_KEY` and nothing else: the folder's `vibase.json` and the machine's profiles
// must not steer that call, even when the folder names another instance or the config's default profile signs in to one.
describe('2b. the deploy tooling call (--server + VIBASE_API_KEY, no profile)', () => {
  it('neither the folder (naming another instance), nor the default profile, nor a broken vibase.json is read: the key goes to --server only', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['work', OTHER, K('a')],
        ['default', OTHER, K('b')],
      ],
      'default',
    )
    for (const file of [{ worker: 'vb-x', api_host: 'other.example.com', env: 'work' }, undefined]) {
      r.seen.length = 0
      const dir = folder(
        r,
        file === undefined ? 'broken' : 'other',
        file,
        file === undefined ? '{ not json' : undefined,
      )
      await r.run(['widgets', 'list', '--server', ORIGIN], { cwd: dir, env: { VIBASE_API_KEY: K('m') } })
      expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('m')}`])
    }
  })
})

describe('3. credential selection (D3)', () => {
  const run = (r: R, env: Record<string, string> = {}, f: unknown = FULL) => list(r, folder(r, 'f', f), undefined, env)
  it('VIBASE_API_KEY wins', async () => {
    const r = setup()
    profiles(r, [['work', ORIGIN, K('a')]])
    await run(r, { VIBASE_API_KEY: K('z') })
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('z')}`])
  })
  it('the profile named by env wins over a matching default', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['d', ORIGIN, K('d')],
        ['work', ORIGIN, K('a')],
      ],
      'd',
    )
    await run(r)
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('a')}`])
  })
  it('a matching default wins over another single match when env names nothing', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['d', ORIGIN, K('d')],
        ['x', ORIGIN, K('x')],
      ],
      'd',
    )
    await run(r, {}, { api_host: HOST })
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('d')}`])
  })
  it('the only match is used', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['x', ORIGIN, K('x')],
        ['o', OTHER, K('b')],
      ],
      'o',
    )
    await run(r, {}, { api_host: HOST })
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('x')}`])
  })
  it('two matches and neither rule: ambiguous_profile naming both and the path', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['x', ORIGIN, K('x')],
        ['y', ORIGIN, K('y')],
      ],
      'o',
    )
    const res = await run(r, {}, { api_host: HOST })
    expect(res.code).toBe(2)
    const e = err(res.stderr)
    expect(e.code).toBe('ambiguous_profile')
    expect(e.message).toMatch(/x/)
    expect(e.message).toMatch(/y/)
    expect(e.message).toContain('vibase.json')
    expect(authed(r)).toEqual([])
  })
  it('none: no_credential naming vibase login and the path; another server profile is never used', async () => {
    const r = setup()
    profiles(r, [['work', OTHER, K('b')]], 'work')
    const res = await run(r)
    expect(res.code).toBe(2)
    const e = err(res.stderr)
    expect(e.code).toBe('no_credential')
    expect(e.message).toContain('vibase login')
    expect(e.message).toContain('vibase.json')
    expect(authed(r)).toEqual([])
  })
})

describe('4. no credential needed, no refusal (D3, D6)', () => {
  for (const [label, list_] of [
    ['no matching profile', [] as [string, string, string][]],
    [
      'two matches',
      [
        ['x', ORIGIN, K('x')],
        ['y', ORIGIN, K('y')],
      ] as [string, string, string][],
    ],
  ] as const) {
    it(`bare vibase prints help naming the folder's server: ${label}`, async () => {
      const r = setup()
      profiles(r, list_)
      const res = await r.run([], { cwd: folder(r, 'f', { api_host: HOST }) })
      expect(res.code).toBe(0)
      expect(res.stdout).toContain(ORIGIN)
    })
  }
})

describe('5. reading the file (D4)', () => {
  const refused = async (raw: string, code: string) => {
    const r = setup()
    const dir = folder(r, 'f', undefined, raw)
    const res = await r.run([], { cwd: dir })
    expect(res.code).toBe(2)
    const e = err(res.stderr)
    expect(e.code).toBe(code)
    expect(e.message).toContain(join(dir, 'vibase.json'))
    expect(res.stderr).not.toContain('SENTINEL')
    expect(authed(r)).toEqual([])
  }
  const bad = [
    '{ nope',
    '[1]',
    '"x"',
    '{}',
    '{"api_host":"https://crm.example.com","zz":"SENTINEL"}',
    '{"api_host":"crm.example.com:8787"}',
    '{"api_host":"crm.example.com/x"}',
    '{"api_host":"","zz":"SENTINEL"}',
  ]
  for (const raw of bad) it(`instance_file_invalid: ${raw}`, () => refused(raw, 'instance_file_invalid'))
  for (const raw of [
    '{"stage":"init","zz":"SENTINEL"}',
    '{"stage":"init","workers_dev":true,"worker":"x"}',
    '{"api_host":"crm.example.com","stage":"init"}',
  ])
    it(`instance_not_set_up: ${raw}`, () => refused(raw, 'instance_not_set_up'))
  it('ignores unknown keys and an invalid env', async () => {
    const r = setup()
    profiles(r, [['default', ORIGIN, K('a')]], 'default')
    const dir = folder(r, 'f', { api_host: HOST, env: 'bad name!', other: { x: 1 }, worker: 'w' })
    await r.run(['widgets', 'list'], { cwd: dir })
    expect(usedKey(r)).toEqual([`${ORIGIN} Bearer ${K('a')}`])
  })
})

describe('6. login and logout in a folder (D5)', () => {
  const cfg = (r: R) => JSON.parse(readFileSync(r.configFile, 'utf8'))
  it('--api-key login with no --server stores the folder origin under the env name', async () => {
    const r = setup()
    const dir = folder(r, 'f', FULL)
    const res = await r.run(['login', '--api-key'], { cwd: dir, stdin: K('a') + '\n' })
    expect(res.code).toBe(0)
    expect(cfg(r)).toMatchObject({ default_profile: 'work', profiles: { work: { server: ORIGIN, api_key: K('a') } } })
  })
  it('device login with no --server signs in to the folder origin', async () => {
    const r = setup()
    const res = await r.run(['login'], { cwd: folder(r, 'f', FULL) })
    // the fake instance serves no device flow; the point is the target
    expect(r.seen.map((s) => s.url)).toContain(`${ORIGIN}/.well-known/vibase`)
    expect(res.code).toBe(2)
  })
  it('--profile and VIBASE_PROFILE override the name', async () => {
    const r = setup()
    const dir = folder(r, 'f', FULL)
    await r.run(['login', '--api-key', '--profile', 'p1'], { cwd: dir, stdin: K('a') })
    await r.run(['login', '--api-key'], { cwd: dir, stdin: K('b'), env: { VIBASE_PROFILE: 'p2' } })
    expect(Object.keys(cfg(r).profiles).sort()).toEqual(['p1', 'p2'])
  })
  it('a same-named profile of another server: profile_server_mismatch, config unchanged', async () => {
    const r = setup()
    profiles(r, [['work', OTHER, K('b')]], 'work')
    const before = readFileSync(r.configFile, 'utf8')
    for (const argv of [['login', '--api-key'], ['login']]) {
      const res = await r.run(argv, { cwd: folder(r, 'f', FULL), stdin: K('a') })
      expect(res.code).toBe(2)
      expect(err(res.stderr).code).toBe('profile_server_mismatch')
      expect(err(res.stderr).message).toContain(OTHER)
    }
    expect(readFileSync(r.configFile, 'utf8')).toBe(before)
  })
  it('same-server profile replaced; default_profile only when unset', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['work', ORIGIN, K('b')],
        ['hq', OTHER, K('c')],
      ],
      'hq',
    )
    const res = await r.run(['login', '--api-key'], { cwd: folder(r, 'f', FULL), stdin: K('a') })
    expect(res.code).toBe(0)
    expect(cfg(r).profiles.work.api_key).toBe(K('a'))
    expect(cfg(r).default_profile).toBe('hq')
  })
  it('logout in a folder removes the selected profile, not the default; --profile still wins', async () => {
    const r = setup()
    profiles(
      r,
      [
        ['work', ORIGIN, K('a')],
        ['hq', OTHER, K('c')],
      ],
      'hq',
    )
    const dir = folder(r, 'f', FULL)
    const res = await r.run(['logout'], { cwd: dir })
    expect(res.code).toBe(0)
    expect(Object.keys(cfg(r).profiles)).toEqual(['hq'])
    expect(cfg(r).default_profile).toBe('hq')
    const res2 = await r.run(['logout', '--profile', 'hq'], { cwd: dir })
    expect(res2.code).toBe(0)
    expect(cfg(r).profiles).toEqual({})
  })
  it('outside a folder login still needs --server, logout removes the default', async () => {
    const r = setup()
    const res = await r.run(['login', '--api-key'], { stdin: K('a') })
    expect(res.code).toBe(2)
    expect(err(res.stderr).message).toContain('--server')
    profiles(r, [['d', OTHER, K('c')]], 'd')
    expect((await r.run(['logout'])).code).toBe(0)
    expect(cfg(r).profiles).toEqual({})
  })
})

describe('7. nothing written to or read from the folder (non-goals)', () => {
  const snapshot = (dir: string) =>
    readdirSync(dir)
      .sort()
      .map((f) => `${f}:${readFileSync(join(dir, f), 'utf8')}`)
  it('login, a command and logout leave the folder byte-identical; its .env is never used', async () => {
    const r = setup()
    const dir = folder(r, 'f', FULL)
    writeFileSync(join(dir, '.env'), `VIBASE_API_KEY=${K('s')}\n`)
    const before = snapshot(dir)
    // no profile: the .env key is not a credential
    const none = await list(r, dir)
    expect(err(none.stderr).code).toBe('no_credential')
    await r.run(['login', '--api-key'], { cwd: dir, stdin: K('a') })
    await list(r, dir)
    await r.run(['logout'], { cwd: dir })
    expect(snapshot(dir)).toEqual(before)
    for (const u of usedKey(r)) expect(u).not.toContain(K('s'))
    expect(existsSync(join(dir, '.vibase'))).toBe(false)
  })
})

describe('8. every entry path uses the ladder', () => {
  it('gen types in a folder resolves the folder server', async () => {
    const r = setup()
    profiles(r, [['hq', OTHER, K('b')]], 'hq')
    const dir = folder(r, 'f', { api_host: HOST })
    await r.run(['gen', 'types', '--out', 'o'], { cwd: dir })
    const hosts = r.seen.map((s) => new URL(s.url).origin)
    expect(hosts.length).toBeGreaterThan(0)
    expect(hosts.every((h) => h === ORIGIN)).toBe(true)
  })
  it('the real bin run with cwd in an init-shape folder exits 2 with instance_not_set_up', () => {
    const r = setup()
    const dir = folder(r, 'f', { stage: 'init' })
    const bin = fileURLToPath(new URL('./bin.ts', import.meta.url))
    const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url))
    const res = spawnSync(tsx, [bin, 'widgets', 'list'], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: r.dir, XDG_CONFIG_HOME: r.dir, XDG_CACHE_HOME: r.dir },
    })
    expect(res.status).toBe(2)
    expect(JSON.parse(res.stderr).error.code).toBe('instance_not_set_up')
    expect(res.stderr).toContain(join(dir, 'vibase.json'))
  })
})
