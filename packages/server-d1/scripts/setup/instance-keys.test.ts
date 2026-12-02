// [[CHN750]] groups 2 and 6 ([[CHN737]] D12, D13, P1): the two instance keys in setup's secrets step, one body over BOTH front-ends (`vibase-server setup` and `setup:remote`), against fakes
// only. Each front-end has one fixture builder (`FRONT_ENDS`). Every value below is a fake sentinel; none may reach a log line, a result or an argv.
import { chmodSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { credentialsKeyOf } from '@vibase/api'
import { afterEach, describe, expect, it } from 'vitest'
import type { WorkerD1 } from '../../src/test/kit.js'
import { runSetup as runInstanceSetup } from '../instance/setup.js'
import { API_HOST, setupWorld } from '../instance/setup-kit.js'
import { cleanup, SECRETS_TEXT } from '../instance/test-kit.js'
import { expectWorkerAccepts } from '../instance/instance-keys-judge-kit.js'
import { runSetup as runRemoteSetup } from './run.js'
import { makeWorld, memoryControl } from './test/world.js'

afterEach(() => cleanup())

const CK = 'CREDENTIALS_KEY'
const OSS = 'OAUTH_STATE_SECRET'
const KEYS = [CK, OSS] as const
type Key = (typeof KEYS)[number]
const HELD: Record<Key, string> = {
  [CK]: Buffer.alloc(32, 9).toString('base64'),
  [OSS]: 'SENTINEL_HELD_STATE_SECRET',
}
type Auth = 'none' | 'better-auth'

interface Scenario {
  auth: Auth
  /** The keys the secrets file already holds. */
  file: readonly Key[]
  /** The keys the Worker already has. */
  worker: readonly Key[]
  flags?: string[]
  /** Extra lines of the secrets file. */
  extra?: string
  /** Appending to the secrets file fails. */
  failAppend?: boolean
  failBulk?: boolean
}
interface Outcome {
  failed: boolean
  /** Every `secret bulk` payload. */
  bulk: Record<string, string>[]
  /** The secrets file's text before and after the run. */
  before: string
  after: string
  /** The secrets file's text at the moment of each `secret bulk`. */
  atPut: string[]
  /** Every printed line. */
  output: string
  /** Wrangler or subprocess argvs, joined. */
  argvs: string
  /** A second run over the same world (the file and the Worker as the first left them). */
  again(): Promise<Outcome>
}

const fileLines = (s: Scenario): string => `${s.file.map((n) => `${n}=${HELD[n]}\n`).join('')}${s.extra ?? ''}`

/** `vibase-server setup --only secrets` after its `config:write`: a real secrets file on disk, the kit's fake wrangler. */
async function instance(s: Scenario): Promise<Outcome> {
  // A Better Auth Worker that already has `AUTH_SECRET` (state d), so only the instance keys move.
  const base = s.auth === 'better-auth' ? ['AUTH_SECRET'] : []
  const world = setupWorld({
    d1: {} as WorkerD1,
    secretsText: `${SECRETS_TEXT}${fileLines(s)}`,
    sim: {
      d1s: [
        { uuid: '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b', name: 'vb-crm-demo' },
        { uuid: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', name: 'vb-control-demo' },
      ],
      r2s: ['vb-bodies-demo'],
      deployed: { version: '0.1.0', commit: 'abc1234' },
      secrets: [...base, ...s.worker],
      failBulk: s.failBulk,
    },
  })
  if (s.failAppend) chmodSync(world.w.secretsPath, 0o400)
  const read = () => readFileSync(world.w.secretsPath, 'utf8')
  const argv = [
    '--env',
    'demo',
    '--api-host',
    API_HOST,
    '--auth',
    s.auth,
    ...(s.auth === 'better-auth' ? ['--owner-email', 'owner@example.com'] : []),
  ]
  expect(await runInstanceSetup([...argv, '--only', 'config:write'], world.w.deps), world.w.all()).toBe(0)
  const once = async (): Promise<Outcome> => {
    const before = read()
    const from = { bulk: world.sim.bulk.length, put: world.sim.bulkFile.length, out: world.w.out.length }
    const errFrom = world.w.err.length
    const code = await runInstanceSetup([...argv, '--only', 'secrets', ...(s.flags ?? [])], world.w.deps)
    return {
      failed: code !== 0,
      bulk: world.sim.bulk.slice(from.bulk),
      before,
      after: read(),
      atPut: world.sim.bulkFile.slice(from.put).map((t) => t ?? ''),
      output: [...world.w.out.slice(from.out), ...world.w.err.slice(errFrom)].join('\n'),
      argvs: world.w.wrangler.map((c) => c.args.join(' ')).join('\n'),
      again: async () => {
        world.sim.failBulk = false
        return once()
      },
    }
  }
  return once()
}

const D1S = [
  { uuid: '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b', name: 'vb-crm-acme' },
  { uuid: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', name: 'vb-control-acme' },
]
const REMOTE_HOST = 'api.acme.vibase.ai'

/** `setup:remote --only secrets` after its `config:write`: the env file is the fake's, and its events record the file-before-put order. */
async function remote(s: Scenario): Promise<Outcome> {
  const base = s.auth === 'better-auth' ? ['AUTH_SECRET'] : []
  const w = makeWorld({
    d1: memoryControl(),
    d1s: D1S,
    r2s: ['vb-bodies-acme'],
    clerkEnvText: fileLines(s),
    secrets: [...base, ...s.worker],
    failBulk: s.failBulk,
  })
  const atPut: string[] = []
  const exec = w.deps.exec
  w.deps.exec = async (cmd) => {
    if (cmd.args.includes('secret') && cmd.args.includes('bulk')) atPut.push(w.state.envFileText ?? '')
    return exec(cmd)
  }
  if (s.failAppend)
    w.deps.appendEnvFileVar = () => {
      throw new Error('EACCES')
    }
  const argv = [
    '--env',
    'acme',
    '--auth',
    s.auth,
    '--api-host',
    REMOTE_HOST,
    ...(s.auth === 'better-auth' ? ['--owner-email', 'owner@example.com'] : []),
  ]
  const written = await runRemoteSetup([...argv, '--only', 'config:write'], { CONFIRM_REMOTE: '1' }, w.deps)
  expect(written.exitCode, w.logs.join('\n')).toBe(0)
  const once = async (): Promise<Outcome> => {
    const before = w.state.envFileText ?? ''
    const from = { bulk: w.secretInputs.length, put: atPut.length, logs: w.logs.length }
    const o = await runRemoteSetup([...argv, '--only', 'secrets', ...(s.flags ?? [])], { CONFIRM_REMOTE: '1' }, w.deps)
    return {
      failed: o.exitCode !== 0,
      bulk: w.secretInputs.slice(from.bulk).map((t) => JSON.parse(t) as Record<string, string>),
      before,
      after: w.state.envFileText ?? '',
      atPut: atPut.slice(from.put),
      output: [...w.logs.slice(from.logs), JSON.stringify(o.results)].join('\n'),
      argvs: w.argv.map((a) => a.join(' ')).join('\n'),
      again: async () => {
        w.state.failBulk = false
        return once()
      },
    }
  }
  return once()
}

const FRONT_ENDS = { 'vibase-server setup': instance, 'setup:remote': remote } as const

const SUBSETS: Key[][] = [[], [CK], [OSS], [CK, OSS]]
const label = (k: readonly Key[]) => (k.length === 0 ? 'neither' : k.length === 2 ? 'both' : k[0]!)

/** No value, held or generated, is printed or put on an argv. */
function noLeak(o: Outcome): void {
  const values = [...Object.values(HELD), ...Object.values(parseEnv(o.after)), ...o.bulk.flatMap(Object.values)]
  for (const v of values.filter((x): x is string => !!x && x.length > 8))
    expect(`${o.output}\n${o.argvs}`.includes(v), 'a secret value was printed').toBe(false)
}

for (const [frontEnd, run] of Object.entries(FRONT_ENDS)) {
  describe(`${frontEnd}: the instance keys in the secrets step (D12, P1)`, () => {
    for (const auth of ['none', 'better-auth'] as const)
      for (const file of SUBSETS)
        for (const worker of SUBSETS)
          it(`--auth ${auth}, no Gmail: file holds ${label(file)}, Worker has ${label(worker)}`, async () => {
            const o = await run({ auth, file, worker })
            expect(o.failed, o.output).toBe(false)
            const due = KEYS.filter((n) => !worker.includes(n))
            const generated = due.filter((n) => !file.includes(n))
            expect(o.bulk).toHaveLength(due.length === 0 ? 0 : 1)
            const put = o.bulk[0] ?? {}
            expect(Object.keys(put).sort()).toEqual([...due].sort())
            for (const n of due.filter((x) => file.includes(x))) expect(put[n]).toBe(HELD[n])
            // the file keeps its bytes and gains exactly the generated lines, each before the put
            expect(o.after.startsWith(o.before)).toBe(true)
            const added = o.after.slice(o.before.length).split('\n').filter(Boolean)
            expect(added.map((l) => l.split('=')[0]).sort()).toEqual([...generated].sort())
            for (const n of generated) {
              expect(parseEnv(o.after)[n]).toBe(put[n])
              expect(parseEnv(o.atPut[0]!)[n], `${n} must be in the file before the put`).toBe(put[n])
              expect(credentialsKeyOf({ CREDENTIALS_KEY: put[n] }).key).not.toBeNull()
              expect(o.output).toContain(n)
            }
            if (generated.includes(CK)) expect(o.output).toMatch(/losing CREDENTIALS_KEY/)
            else expect(o.output).not.toMatch(/losing CREDENTIALS_KEY/)
            noLeak(o)
          })

    it('--rotate-secrets with both present puts OAUTH_STATE_SECRET and never CREDENTIALS_KEY, which is reported kept', async () => {
      const o = await run({ auth: 'none', file: KEYS, worker: KEYS, flags: ['--rotate-secrets'] })
      expect(o.failed, o.output).toBe(false)
      expect(o.bulk).toEqual([{ [OSS]: HELD[OSS] }])
      expect(o.output).toMatch(/CREDENTIALS_KEY kept: stored credentials are encrypted under it/)
      expect(o.after).toBe(o.before)
      noLeak(o)
    })

    it('--rotate-secrets with both on the Worker and neither in the file generates and puts nothing', async () => {
      const o = await run({ auth: 'none', file: [], worker: KEYS, flags: ['--rotate-secrets'] })
      expect(o.failed, o.output).toBe(false)
      expect(o.bulk).toEqual([])
      expect(o.after).toBe(o.before)
      expect(o.output).toMatch(/OAUTH_STATE_SECRET kept: .+ holds no value to rotate it to/)
    })

    it('with both on the Worker, "not applied without --rotate-secrets" speaks only of the keys the file holds', async () => {
      const both = await run({ auth: 'none', file: KEYS, worker: KEYS })
      expect(both.output).toMatch(
        /OAUTH_STATE_SECRET and CREDENTIALS_KEY are present and kept as they are: a changed value in the secrets file is not applied without --rotate-secrets \(which never replaces CREDENTIALS_KEY\)/,
      )
      const one = await run({ auth: 'none', file: [OSS], worker: KEYS })
      expect(one.output).toMatch(/OAUTH_STATE_SECRET are present and kept as they are/)
      expect(one.output).not.toMatch(/which never replaces|CREDENTIALS_KEY are present/)
      const neither = await run({ auth: 'none', file: [], worker: KEYS })
      expect(neither.output).toContain('OAUTH_STATE_SECRET and CREDENTIALS_KEY are on the Worker: nothing to put')
      expect(neither.output).not.toMatch(/not applied without|holds no value to rotate/)
    })

    it('--rotate-secrets still puts an absent CREDENTIALS_KEY from the file', async () => {
      const o = await run({ auth: 'none', file: KEYS, worker: [OSS], flags: ['--rotate-secrets'] })
      expect(Object.keys(o.bulk[0] ?? {}).sort()).toEqual([CK, OSS])
    })

    it('--dry-run names what it would generate and put, and appends and puts nothing', async () => {
      const o = await run({ auth: 'none', file: [OSS], worker: [], flags: ['--dry-run'] })
      expect(o.failed, o.output).toBe(false)
      expect(o.output).toMatch(/would generate CREDENTIALS_KEY into .+ and put OAUTH_STATE_SECRET, CREDENTIALS_KEY/)
      expect(o.bulk).toEqual([])
      expect(o.after).toBe(o.before)
      noLeak(o)
    })

    it('a failed append puts nothing', async () => {
      const o = await run({ auth: 'none', file: [], worker: [], failAppend: true })
      expect(o.failed).toBe(true)
      expect(o.output).toMatch(/could not be written to .+; nothing was put/)
      expect(o.bulk).toEqual([])
      expect(o.atPut).toEqual([])
      noLeak(o)
    })

    it('a failed put leaves the generated values in the file, says so, and the next run puts those same values', async () => {
      const o = await run({ auth: 'none', file: [], worker: [], failBulk: true })
      expect(o.failed).toBe(true)
      expect(o.output).toMatch(/OAUTH_STATE_SECRET, CREDENTIALS_KEY are in .+, the next run puts them/)
      const held = parseEnv(o.after)
      expect(held[CK]).toBeTruthy()
      expect(held[OSS]).toBeTruthy()
      noLeak(o)
      const next = await o.again()
      expect(next.failed, next.output).toBe(false)
      expect(next.bulk).toEqual([{ [OSS]: held[OSS], [CK]: held[CK] }])
      expect(next.after).toBe(o.after)
      noLeak(next)
    })

    it('a CREDENTIALS_KEY in the file that the Worker would reject is refused by name before anything is put', async () => {
      const bad = Buffer.alloc(16, 3).toString('base64')
      const o = await run({ auth: 'none', file: [], worker: [], extra: `CREDENTIALS_KEY=${bad}\n` }).catch(
        (e: Error) => e,
      )
      // setup:remote's first step in the fixture is `config:write`, which refuses too.
      const said = o instanceof Error ? o.message : o.output
      expect(said).toMatch(/CREDENTIALS_KEY in .+ must be standard-alphabet, padded base64/)
      expect(said).not.toContain(bad)
      if (!(o instanceof Error)) {
        expect(o.failed).toBe(true)
        expect(o.bulk).toEqual([])
      }
    })

    it('the keys it generates pass the Worker instance check and parser', async () => {
      const o = await run({ auth: 'none', file: [], worker: [] })
      expect(o.bulk, o.output).toHaveLength(1)
      const put = o.bulk[0]!
      await expectWorkerAccepts({ CREDENTIALS_KEY: put[CK], OAUTH_STATE_SECRET: put[OSS] })
    })

    const NONE_TAIL =
      frontEnd === 'setup:remote'
        ? 'add them and re-run setup'
        : 'Gmail on --auth none is set at install only; setup accepts a re-run only before there is an owner or a custom schema'
    it.each([
      ['none', NONE_TAIL],
      ['better-auth', 'add it later on https://<host>/app/accounts'],
    ] as const)(
      'D13: --auth %s, a file with the two keys and no Google client is gmail off, and the line says "%s"',
      async (auth, tail) => {
        const host = frontEnd === 'setup:remote' ? REMOTE_HOST : API_HOST
        const o = await run({ auth, file: KEYS, worker: auth === 'better-auth' ? ['CREDENTIALS_KEY'] : [] })
        expect(o.failed, o.output).toBe(false)
        const line = o.output.split('\n').find((l) => l.startsWith('gmail: off'))
        // `setup:remote`'s header is printed by `config:write`'s run too; this is the secrets run's.
        expect(line?.replace(/are not set in [^)]+\)/, 'are not set in <file>)')).toBe(
          `gmail: off (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set in <file>): ${tail.replace('<host>', host)}`,
        )
        expect(o.output).not.toMatch(/part of the Gmail group/)
      },
    )
  })
}

describe('setup:remote without --only runs the secrets step on --auth none with no Gmail', () => {
  it('lists the would-put of both keys in a full dry run', async () => {
    const w = makeWorld({ d1: memoryControl(), d1s: D1S, r2s: ['vb-bodies-acme'], clerkEnvText: null })
    const argv = ['--env', 'acme', '--auth', 'none', '--api-host', REMOTE_HOST]
    await runRemoteSetup([...argv, '--only', 'config:write'], { CONFIRM_REMOTE: '1' }, w.deps)
    const o = await runRemoteSetup([...argv, '--dry-run'], {}, w.deps)
    expect(o.results.map((r) => r.step)).toContain('secrets')
  })
})
