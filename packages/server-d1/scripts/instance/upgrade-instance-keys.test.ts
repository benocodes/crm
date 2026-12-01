// [[CHN750]] groups 3 and 4 ([[CHN737]] D12, P2, P3): the one upgrade/redeploy runner puts the instance keys a Worker lacks. Everything runs against the kit's fake wrangler and fake `fetch`:
// no network, no Cloudflare. Every value below is a fake sentinel; neither a held nor a generated one may reach a printed line, an argv or a generated config.
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { credentialsKeyOf } from '@vibase/api'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runRedeploy, runUpgrade, secretBulkArgs, secretListArgs } from './upgrade.js'
import { expectWorkerAccepts } from './instance-keys-judge-kit.js'
import {
  bindingOf,
  captureHealthBody,
  cleanup,
  CONTROL_ALL,
  makeWorld,
  PKG_COMMIT,
  SECRETS_TEXT,
  trackerJson,
  type World,
  type WorldOptions,
} from './test-kit.js'

afterEach(cleanup)
let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)

const PKG_VERSION = '0.1.0'
const ALL = ['0001_a.sql', '0002_b.sql']
const CK = 'CREDENTIALS_KEY'
const OSS = 'OAUTH_STATE_SECRET'
const HELD = { [CK]: Buffer.alloc(32, 9).toString('base64'), [OSS]: 'SENTINEL_HELD_STATE_SECRET' }
const held = (...names: (keyof typeof HELD)[]) => names.map((n) => `${n}=${HELD[n]}\n`).join('')

interface Sim {
  /** Secret names on the Worker. */
  worker: string[]
  /** The instance already runs the package's build. */
  current: boolean
  failList?: boolean
  listOutput?: string
  /** `secret bulk` fails, echoing its stdin on stderr: a wrangler failure must still leak nothing. */
  failBulk?: boolean
  crm: string[]
  deployed: boolean
  bulk: Record<string, string>[]
  /** The secrets file at each `secret bulk`. */
  atPut: string[]
}
const sim = (over: Partial<Sim> = {}): Sim => ({
  worker: [],
  current: false,
  crm: [...ALL],
  deployed: false,
  bulk: [],
  atPut: [],
  ...over,
})
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function worldFor(s: Sim, o: WorldOptions = {}): World {
  let w: World
  w = makeWorld({
    ...o,
    fetch: (url) => {
      const path = new URL(url).pathname
      if (path === '/health') {
        const now = s.current || s.deployed
        return json(200, {
          ...HEALTH,
          initialised: true,
          version: now ? PKG_VERSION : '0.0.9',
          commit: now ? PKG_COMMIT : '1111111',
          migrations: { ...HEALTH.migrations, status: s.crm.length === ALL.length ? 'current' : 'behind' },
        })
      }
      if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
    runner: (args, _env, input) => {
      const sub = args.slice(0, 3).join(' ')
      if (sub.startsWith('secret list'))
        return s.failList
          ? { status: 1, stdout: '', stderr: 'list blew up' }
          : {
              status: 0,
              stdout: s.listOutput ?? JSON.stringify(s.worker.map((name) => ({ name, type: 'secret_text' }))),
              stderr: '',
            }
      if (sub.startsWith('secret bulk')) {
        s.atPut.push(existsSync(w.secretsPath) ? readFileSync(w.secretsPath, 'utf8') : '')
        if (s.failBulk) return { status: 1, stdout: '', stderr: `bulk blew up on ${input}` }
        const values = JSON.parse(input ?? '{}') as Record<string, string>
        s.bulk.push(values)
        s.worker.push(...Object.keys(values))
        return { status: 0, stdout: 'Success! Uploaded secrets', stderr: '' }
      }
      if (sub.startsWith('d1 execute'))
        return { status: 0, stdout: trackerJson(bindingOf(args) === 'CONTROL_DB' ? CONTROL_ALL : s.crm), stderr: '' }
      if (sub.startsWith('d1 migrations apply')) {
        if (bindingOf(args) === 'DB') s.crm = [...ALL]
        return { status: 0, stdout: 'applied', stderr: '' }
      }
      if (sub.startsWith('deploy')) {
        s.deployed = true
        return { status: 0, stdout: 'deployed', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
    },
  })
  return w
}

type Mode = 'upgrade' | 'redeploy'
const runners = { upgrade: runUpgrade, redeploy: runRedeploy }
const secretsText = (w: World) => readFileSync(w.secretsPath, 'utf8')
async function run(mode: Mode, s: Sim, o: { text?: string; extra?: string[]; world?: WorldOptions } = {}) {
  const w = worldFor(s, { secretsText: o.text ?? SECRETS_TEXT, ...o.world })
  const before = secretsText(w)
  const code = await runners[mode](['--env', 'demo', ...(o.extra ?? [])], w.deps)
  noLeak(w, s)
  return { w, s, code, before }
}
/** No held or generated key value in any line, argv or generated config. */
function noLeak(w: World, s: Sim): void {
  const file = existsSync(w.secretsPath) ? parseEnv(secretsText(w)) : {}
  const values = [...Object.values(HELD), file[CK], file[OSS], ...s.bulk.flatMap(Object.values)]
  const surface = [w.all(), ...w.wrangler.map((c) => `${c.args.join(' ')} ${c.configText ?? ''}`)].join('\n')
  for (const v of values.filter((x): x is string => !!x))
    expect(surface.includes(v), 'a key value was printed').toBe(false)
}
/** The wrangler calls by kind, in order, without the tracker reads. */
const steps = (w: World) =>
  w.wrangler
    .filter((c) => !(c.args[0] === 'd1' && c.args[1] === 'execute'))
    .map((c) => (c.args[0] === 'secret' ? `secret ${c.args[1]}` : c.args[0] === 'd1' ? 'migrate' : c.args[0]!))
const remoteWrites = (w: World) => steps(w).filter((v) => v !== 'secret list')

describe('the exact secret calls: the package wrangler on the generated config, never --env', () => {
  it('pins both argument lists', () => {
    expect(secretListArgs('/t/wrangler.jsonc')).toEqual([
      'secret',
      'list',
      '--format',
      'json',
      '-c',
      '/t/wrangler.jsonc',
    ])
    expect(secretBulkArgs('/t/wrangler.jsonc')).toEqual(['secret', 'bulk', '-c', '/t/wrangler.jsonc'])
  })
  it('the runner issues exactly those, with the values on stdin only', async () => {
    const { w } = await run('upgrade', sim())
    const calls = w.wrangler.filter((c) => c.args[0] === 'secret')
    expect(calls.map((c) => c.args)).toEqual([
      secretListArgs(calls[0]!.configPath!),
      secretBulkArgs(calls[1]!.configPath!),
    ])
    expect(calls[0]!.input).toBeUndefined()
    expect(Object.keys(JSON.parse(calls[1]!.input!)).sort()).toEqual([CK, OSS])
    for (const c of calls) {
      expect(c.cwd).toBe(dirname(c.configPath!))
      expect(Object.keys(c.env).sort()).not.toContain(CK)
    }
  })
})

for (const mode of ['upgrade', 'redeploy'] as const) {
  describe(`${mode}: the key step (D12, P2)`, () => {
    it('a Worker with both gets no put and no file write', async () => {
      const { w, s, code, before } = await run(mode, sim({ worker: [CK, OSS] }))
      expect(code, w.all()).toBe(0)
      expect(s.bulk).toEqual([])
      expect(secretsText(w)).toBe(before)
      expect(steps(w)).toContain('secret list')
      expect(w.out.join('\n')).not.toMatch(/instance key/)
    })

    it('puts a lacked key held in the file from the file, without writing it', async () => {
      const { w, s, code, before } = await run(mode, sim({ worker: [OSS] }), { text: SECRETS_TEXT + held(CK) })
      expect(code, w.all()).toBe(0)
      expect(s.bulk).toEqual([{ [CK]: HELD[CK] }])
      expect(secretsText(w)).toBe(before)
      expect(w.out.join('\n')).toContain(`instance key to put: ${CK} (from ${w.secretsPath})`)
      expect(w.out.join('\n')).not.toMatch(/losing CREDENTIALS_KEY/)
    })

    it('generates a lacked key the file does not hold, appends it before the put, keeps earlier bytes and mode 600', async () => {
      const text = `${SECRETS_TEXT}# kept\r\nOTHER = "as it is"`
      const { w, s, code, before } = await run(mode, sim(), { text })
      expect(code, w.all()).toBe(0)
      expect(s.bulk).toHaveLength(1)
      const put = s.bulk[0]!
      expect(Object.keys(put).sort()).toEqual([CK, OSS])
      expect(credentialsKeyOf({ CREDENTIALS_KEY: put[CK] }).key).not.toBeNull()
      const after = secretsText(w)
      expect(after.startsWith(before)).toBe(true)
      expect(after.slice(before.length).split('\n').filter(Boolean).sort()).toEqual(
        [`${CK}=${put[CK]}`, `${OSS}=${put[OSS]}`].sort(),
      )
      expect(parseEnv(s.atPut[0]!)[CK]).toBe(put[CK])
      expect(parseEnv(s.atPut[0]!)[OSS]).toBe(put[OSS])
      expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
      const out = w.out.join('\n')
      expect(out).toContain(`instance key to put: ${CK} (generated into ${w.secretsPath})`)
      expect(out).toContain(`instance key to put: ${OSS} (generated into ${w.secretsPath})`)
      expect(out).toMatch(/back .*up.*losing CREDENTIALS_KEY/)
    })

    it('one key from the file and one generated, in one put, after the deploy and before verify', async () => {
      const { w, s, code } = await run(mode, sim(), { text: SECRETS_TEXT + held(OSS) })
      expect(code, w.all()).toBe(0)
      expect(s.bulk).toHaveLength(1)
      expect(s.bulk[0]![OSS]).toBe(HELD[OSS])
      expect(parseEnv(secretsText(w))[CK]).toBe(s.bulk[0]![CK])
      const order = steps(w)
      expect(order.indexOf('secret list')).toBeLessThan(order.indexOf('deploy'))
      expect(order.indexOf('secret bulk')).toBe(order.indexOf('deploy') + 1)
      const out = w.out
      expect(out.findIndex((l) => l.startsWith('instance keys: put'))).toBeLessThan(
        out.findIndex((l) => l.startsWith('verify:')),
      )
    })

    it('a Worker that has CREDENTIALS_KEY never gets another, whatever the file holds', async () => {
      const { w, s, code } = await run(mode, sim({ worker: [CK] }), {
        text: `${SECRETS_TEXT}${CK}=not-a-key\n`,
      })
      expect(code, w.all()).toBe(0)
      expect(Object.keys(s.bulk[0]!)).toEqual([OSS])
    })

    it('--dry-run names each put and its source and writes nothing', async () => {
      const { w, s, code, before } = await run(mode, sim(), { text: SECRETS_TEXT + held(CK), extra: ['--dry-run'] })
      expect(code, w.all()).toBe(0)
      const out = w.out.join('\n')
      expect(out).toContain(`instance key to put: ${CK} (from ${w.secretsPath})`)
      expect(out).toContain(`instance key to put: ${OSS} (generated into ${w.secretsPath})`)
      expect(out).toContain('dry run: nothing was changed')
      expect(remoteWrites(w)).toEqual([])
      expect(s.bulk).toEqual([])
      expect(secretsText(w)).toBe(before)
    })

    it('a "no" at the question writes nothing: the plan with the keys came before it', async () => {
      const { w, code, before } = await run(mode, sim(), { world: { terminal: true, answers: ['n'] } })
      expect(code).toBe(0)
      expect(w.out.slice(0, w.asked[0]!.out).join('\n')).toContain(`instance key to put: ${CK}`)
      expect(remoteWrites(w)).toEqual([])
      expect(secretsText(w)).toBe(before)
    })
  })

  describe(`${mode}: refusals and failures (P3)`, () => {
    const refused = (w: World, before: string) => {
      expect(remoteWrites(w)).toEqual([])
      expect(secretsText(w)).toBe(before)
    }

    it('secret list fails: exit 2, no migrate, no deploy, no put, the file unchanged', async () => {
      const { w, code, before } = await run(mode, sim({ failList: true, crm: ['0001_a.sql'] }))
      expect(code, w.all()).toBe(2)
      expect(w.err.join('\n')).toMatch(/wrangler secret list failed \(exit 1\)/)
      refused(w, before)
    })

    it('secret list answers something unreadable: exit 2, nothing remote', async () => {
      const { w, code, before } = await run(mode, sim({ listOutput: 'not json' }))
      expect(code, w.all()).toBe(2)
      expect(w.err.join('\n')).toMatch(/wrangler secret list/)
      refused(w, before)
    })

    for (const extra of [[], ['--dry-run']])
      it(`a key to generate and an unwritable secrets file${extra.length ? ' (--dry-run)' : ''}: exit 2, nothing remote`, async () => {
        const w = worldFor(sim({ crm: ['0001_a.sql'] }), { secretsMode: 0o400 })
        const before = secretsText(w)
        expect(await runners[mode](['--env', 'demo', ...extra], w.deps), w.all()).toBe(2)
        expect(w.err.join('\n')).toContain(w.secretsPath)
        expect(w.err.join('\n')).toMatch(/cannot be written/)
        refused(w, before)
      })

    it('an unwritable file is no obstacle when every lacked key comes from it', async () => {
      const s = sim()
      const w = worldFor(s, { secretsText: SECRETS_TEXT + held(CK, OSS), secretsMode: 0o400 })
      expect(await runners[mode](['--env', 'demo'], w.deps), w.all()).toBe(0)
      expect(s.bulk).toEqual([{ [OSS]: HELD[OSS], [CK]: HELD[CK] }])
    })

    it('a key to generate whose name is already assigned a blank value: exit 2, naming it', async () => {
      const { w, code, before } = await run(mode, sim({ worker: [OSS] }), { text: `${SECRETS_TEXT}${CK}=\n` })
      expect(code, w.all()).toBe(2)
      expect(w.err.join('\n')).toMatch(/CREDENTIALS_KEY is already set in .+ blank/)
      refused(w, before)
    })

    it('a CREDENTIALS_KEY the Worker would reject, due to be put: exit 2, by name, never the value', async () => {
      const bad = Buffer.alloc(16, 3).toString('base64')
      const { w, code, before } = await run(mode, sim({ worker: [OSS] }), { text: `${SECRETS_TEXT}${CK}=${bad}\n` })
      expect(code, w.all()).toBe(2)
      expect(w.err.join('\n')).toMatch(/CREDENTIALS_KEY in .+ must be standard-alphabet, padded base64/)
      expect(w.all()).not.toContain(bad)
      refused(w, before)
    })

    it('a failed put after the append: exit 3, the values are in the file and said to be, and the next run puts those same values', async () => {
      const s = sim({ failBulk: true })
      const { w, code, before } = await run(mode, s)
      expect(code, w.all()).toBe(3)
      const kept = parseEnv(secretsText(w))
      expect(kept[CK]).toBeTruthy()
      expect(kept[OSS]).toBeTruthy()
      expect(secretsText(w).startsWith(before)).toBe(true)
      expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
      expect(w.err.join('\n')).toMatch(/instance keys failed: wrangler secret bulk failed/)
      expect(w.err.join('\n')).toContain(`${OSS}, ${CK} are in ${w.secretsPath}, the next run puts them`)
      noLeak(w, s)
      const after = secretsText(w)
      s.failBulk = false
      expect(await runners[mode](['--env', 'demo'], w.deps), w.all()).toBe(0)
      expect(s.bulk).toEqual([{ [OSS]: kept[OSS], [CK]: kept[CK] }])
      expect(secretsText(w)).toBe(after)
      noLeak(w, s)
    })

    it('a held value the Worker reads differently from the file-wide mask (an inline comment) is masked from a wrangler echo', async () => {
      const { w, code } = await run(mode, sim({ failBulk: true }), {
        text: `${SECRETS_TEXT}${CK}=${HELD[CK]} # kept\n${OSS}=${HELD[OSS]} # signs\n`,
      })
      expect(code, w.all()).toBe(3)
      expect(w.all()).toContain('***')
    })

    it('a failed put of a value from the file: exit 3 saying where the value is', async () => {
      const { w, code, before } = await run(mode, sim({ worker: [OSS], failBulk: true }), {
        text: SECRETS_TEXT + held(CK),
      })
      expect(code, w.all()).toBe(3)
      expect(w.err.join('\n')).toContain(`${CK} is in ${w.secretsPath}, the next run puts it`)
      expect(secretsText(w)).toBe(before)
    })

    it('an append that fails once the run has begun: exit 3, nothing put', async () => {
      const s = sim()
      const w = worldFor(s)
      const runWrangler = w.deps.runWrangler
      // The file turns read-only between the plan's check and the key step.
      w.deps.runWrangler = (args, o) => {
        if (args[0] === 'deploy') chmodSync(w.secretsPath, 0o400)
        return runWrangler(args, o)
      }
      const before = secretsText(w)
      expect(await runners[mode](['--env', 'demo'], w.deps), w.all()).toBe(3)
      expect(w.err.join('\n')).toMatch(/could not be written to .+; nothing was put/)
      expect(s.bulk).toEqual([])
      expect(s.atPut).toEqual([])
      expect(secretsText(w)).toBe(before)
      noLeak(w, s)
    })
  })
}

describe('the keys the runner generates', () => {
  it('pass the Worker instance check and parser', async () => {
    const { s, w } = await run('upgrade', sim())
    expect(s.bulk, w.all()).toHaveLength(1)
    await expectWorkerAccepts({ CREDENTIALS_KEY: s.bulk[0]![CK], OAUTH_STATE_SECRET: s.bulk[0]![OSS] })
  })
})

describe('upgrade on a current build', () => {
  it('with both keys on the Worker: nothing to do, and only the list read', async () => {
    const { w, code } = await run('upgrade', sim({ current: true, worker: [CK, OSS] }))
    expect(code).toBe(0)
    expect(w.out).toContain(`plan: nothing to do, the instance is at ${PKG_VERSION}`)
    expect(steps(w)).toEqual(['secret list'])
  })

  it('with a key missing: the key step runs alone and nothing-to-do is not printed', async () => {
    const { w, s, code } = await run('upgrade', sim({ current: true, worker: [OSS] }))
    expect(code, w.all()).toBe(0)
    expect(w.all()).not.toContain('nothing to do')
    expect(w.out.join('\n')).toContain(`instance key to put: ${CK} (generated into ${w.secretsPath})`)
    expect(steps(w)).toEqual(['secret list', 'secret bulk'])
    expect(Object.keys(s.bulk[0]!)).toEqual([CK])
  })

  it('--dry-run with a key missing names the put and writes nothing', async () => {
    const { w, code, before } = await run('upgrade', sim({ current: true }), { extra: ['--dry-run'] })
    expect(code, w.all()).toBe(0)
    expect(w.all()).not.toContain('nothing to do')
    expect(w.out.join('\n')).toContain(`instance key to put: ${CK}`)
    expect(steps(w)).toEqual(['secret list'])
    expect(secretsText(w)).toBe(before)
  })

  it('a current build with a migration pending still migrates and deploys, then puts the key', async () => {
    const { w, code } = await run('upgrade', sim({ current: true, crm: ['0001_a.sql'] }))
    expect(code, w.all()).toBe(0)
    expect(steps(w)).toEqual(['secret list', 'migrate', 'migrate', 'deploy', 'secret bulk'])
  })

  it('a failed secret list is not "nothing to do": exit 2', async () => {
    const { w, code } = await run('upgrade', sim({ current: true, failList: true }))
    expect(code).toBe(2)
    expect(w.all()).not.toContain('nothing to do')
  })
})

describe('the secrets file may be absent when the process environment supplies the Cloudflare values', () => {
  it('creates it at mode 600 with the generated keys before the put', async () => {
    const s = sim()
    const w = worldFor(s, {
      secretsMode: null,
      processEnv: { CLOUDFLARE_ACCOUNT_ID: 'e2e-acct-0000', CLOUDFLARE_API_TOKEN: 'e2e-token-SECRET-0000' },
    })
    expect(await runUpgrade(['--env', 'demo'], w.deps), w.all()).toBe(0)
    expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
    expect(parseEnv(secretsText(w))[CK]).toBe(s.bulk[0]![CK])
    noLeak(w, s)
  })
})

describe('a symlinked secrets file stays a link, and its target gets the lines', () => {
  it('appends to the target', async () => {
    const s = sim()
    const w = worldFor(s)
    const target = join(mkdtempSync(join(dirname(w.secretsPath), 'real-')), 'kept.env')
    renameSync(w.secretsPath, target)
    symlinkSync(target, w.secretsPath)
    expect(await runUpgrade(['--env', 'demo'], w.deps), w.all()).toBe(0)
    expect(lstatSync(w.secretsPath).isSymbolicLink()).toBe(true)
    expect(parseEnv(readFileSync(target, 'utf8'))[CK]).toBe(s.bulk[0]![CK])
  })
})
