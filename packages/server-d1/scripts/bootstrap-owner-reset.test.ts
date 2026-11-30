// [[OPS307]] D9, D10 on the source twin `bootstrap --remote --env <name> --owner-reset`: the shared suite, then its arguments, its guards (CONFIRM_REMOTE, the Cloudflare credentials) and exit codes.
// P6: bootstrap's refusals and failures both exit 1; there is no dry run on this path.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { openWorkerPair, spyD1, type WorkerPair } from '../src/test/kit.js'
import { runOwnerResetRemote, type OwnerResetRemoteDeps } from './bootstrap-owner-reset.js'
import { ownerResetSuite, seedOwners, BASE, SECRET, type Driver, type RunOptions } from './owner-reset.suite.js'
import { loadRemoteEnv } from './remote.js'

// [[OPS735]]: the secrets Better Auth is composed with are recorded for the shared suite (`vi.mock` is hoisted above every import).
vi.mock('@vibase/auth', async (importOriginal) =>
  (await import('./owner-reset.composed.js')).recordingAuth(await importOriginal()),
)

const UUID = '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b'
const CTL = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

function deps(
  o: RunOptions,
  over: Partial<OwnerResetRemoteDeps> = {},
): OwnerResetRemoteDeps & { out: string[]; err: string[] } {
  const r = o.record ?? {}
  const provider = r.provider ?? 'better-auth'
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    loadEnv: () => {},
    readConfig: () => ({
      name: 'vb-demo',
      d1_databases: [
        { binding: 'DB', database_name: 'vb-crm-demo', database_id: UUID, remote: true },
        ...(r.control === false
          ? []
          : [{ binding: 'CONTROL_DB', database_name: 'vb-control-demo', database_id: CTL, remote: true }]),
      ],
      vars: {
        AUTH_PROVIDER: provider === 'none' ? '' : provider,
        ...(r.baseUrl === null ? {} : { PUBLIC_BASE_URL: r.baseUrl ?? BASE }),
      },
    }),
    getPlatformProxy: async () => ({ env: { DB: o.crm, CONTROL_DB: o.control }, dispose: async () => {} }),
    log: (l) => void out.push(l),
    error: (l) => void err.push(l),
    ...over,
  }
}

/** The names an env file or the process may set here, kept out of the process between runs (`process.loadEnvFile` sets what it reads). */
const LOADED = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'AUTH_SECRET'] as const
async function withCleanEnv<T>(processEnv: Record<string, string | undefined>, fn: (root: string) => Promise<T>) {
  const root = mkdtempSync(join(tmpdir(), 'ops735-root-'))
  for (const k of LOADED) vi.stubEnv(k, processEnv[k])
  try {
    return await fn(root)
  } finally {
    for (const k of LOADED) delete process.env[k]
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}

// The instance's env file is real and read by the real `loadRemoteEnv`: an `AUTH_SECRET` in it (or in the process) reaches the process as it would in a run, and the command must not use it.
const driver: Driver = {
  refused: 1,
  failed: 1,
  run: (o) =>
    withCleanEnv(o.env ?? {}, async (root) => {
      const secret = o.record?.secret === null ? '' : `AUTH_SECRET=${o.record?.secret ?? SECRET}\n`
      // `demo` is a human operator's env: `loadRemoteEnv` reads the root's `.env` for it.
      writeFileSync(join(root, '.env'), `CLOUDFLARE_ACCOUNT_ID=x\nCLOUDFLARE_API_TOKEN=y\n${secret}`)
      const d = deps(o, { loadEnv: (envName) => loadRemoteEnv(envName, `${root}/`) })
      const code = await runOwnerResetRemote(
        ['--remote', '--env', 'demo', '--owner-reset', ...(o.email ? ['--email', o.email] : [])],
        { CONFIRM_REMOTE: '1' },
        d,
      )
      const files = readdirSync(root)
        .map((f) => `${f}\n${readFileSync(join(root, f), 'utf8')}`)
        .join('\n')
      return { code, out: d.out, err: d.err, files }
    }),
}
ownerResetSuite('bootstrap --remote --owner-reset', () => driver, { dryRun: false })

describe('bootstrap --owner-reset: arguments and guards', () => {
  const run = async (
    argv: string[],
    env: NodeJS.ProcessEnv = { CONFIRM_REMOTE: '1' },
    over: Partial<OwnerResetRemoteDeps> = {},
  ) => {
    const d = deps(
      { crm: {} as never, control: {} as never },
      {
        getPlatformProxy: async () => {
          throw new Error('the proxy must not be opened')
        },
        ...over,
      },
    )
    const code = await runOwnerResetRemote(argv, env, d)
    return { code, text: [...d.out, ...d.err].join('\n') }
  }
  it('needs --remote and --env, and refuses every flag that belongs to a bootstrap run', async () => {
    for (const argv of [
      ['--owner-reset'],
      ['--remote', '--owner-reset'],
      ['--env', 'demo', '--owner-reset'],
      ['--remote', '--env', 'demo', '--owner-reset', '--org', 'x'],
      ['--remote', '--env', 'demo', '--owner-reset', '--key-env', 'K'],
      ['--remote', '--env', 'demo', '--owner-reset', '--dry-run'],
    ]) {
      const r = await run(argv)
      expect(r.code, argv.join(' ')).toBe(1)
      expect(r.text).toContain('bootstrap')
    }
  })
  it('needs CONFIRM_REMOTE=1 before anything is read or opened', async () => {
    const r = await run(['--remote', '--env', 'demo', '--owner-reset'], {})
    expect(r.code).toBe(1)
    expect(r.text).toContain('CONFIRM_REMOTE=1')
  })
  it('an env whose config is the placeholder is refused through resolveTarget', async () => {
    const r = await run(
      ['--remote', '--env', 'demo', '--owner-reset'],
      { CONFIRM_REMOTE: '1' },
      { readConfig: () => ({ name: 'vb-demo', d1_databases: [] }) },
    )
    expect(r.code).toBe(1)
    expect(r.text).toMatch(/DB binding/)
  })
})

// [[OPS735]] P3: the source front-end needs only the two Cloudflare values, by `loadEnv`'s own rules (the real `loadRemoteEnv` over a temporary repository root): from `.env.<env>` or from the process.
describe('bootstrap --owner-reset: it needs only the Cloudflare credentials (OPS735 P3)', () => {
  const ENV = 'smoked1'
  const ONLY_CF = 'CLOUDFLARE_ACCOUNT_ID=file-account\nCLOUDFLARE_API_TOKEN=file-token\n'
  let pair: WorkerPair
  beforeAll(async () => {
    pair = await openWorkerPair()
  }, 60_000)
  afterAll(async () => {
    await pair.dispose()
  })
  afterEach(async () => {
    await pair.reset()
  })

  const reset = async (root: string) => {
    await seedOwners(pair, [{ email: 'owner@x.test' }])
    const crm = spyD1(pair.d1)
    const control = spyD1(pair.control)
    let opened = 0
    const d = deps(
      { crm: crm.d1, control: control.d1 },
      {
        loadEnv: (envName) => loadRemoteEnv(envName, `${root}/`),
        getPlatformProxy: async () => {
          opened += 1
          return { env: { DB: crm.d1, CONTROL_DB: control.d1 }, dispose: async () => {} }
        },
      },
    )
    const code = await runOwnerResetRemote(['--remote', '--env', ENV, '--owner-reset'], { CONFIRM_REMOTE: '1' }, d)
    const writes = [...crm.log.statements, ...control.log.statements].filter((q) => /^\s*(insert|update)\b/i.test(q))
    return { code, out: d.out, err: d.err, opened, writes }
  }
  const succeeded = (r: Awaited<ReturnType<typeof reset>>) => {
    expect(r.code, r.err.join('\n')).toBe(0)
    expect(r.out.filter((l) => l.includes('/app/reset-password#token='))).toHaveLength(1)
  }

  it('a .env.<env> holding only the two Cloudflare values: the reset succeeds, and the file is left as it was', () =>
    withCleanEnv({}, async (root) => {
      writeFileSync(join(root, `.env.${ENV}`), ONLY_CF)
      succeeded(await reset(root))
      expect(readFileSync(join(root, `.env.${ENV}`), 'utf8')).toBe(ONLY_CF)
    }))

  it('no .env.<env> at all and both values in the process environment: the reset succeeds and no file is created', () =>
    withCleanEnv({ CLOUDFLARE_ACCOUNT_ID: 'process-account', CLOUDFLARE_API_TOKEN: 'process-token' }, async (root) => {
      succeeded(await reset(root))
      expect(existsSync(join(root, `.env.${ENV}`))).toBe(false)
    }))

  it.each([
    ['no file and nothing in the process', null],
    ['a file with one of the two', 'CLOUDFLARE_ACCOUNT_ID=file-account\n'],
  ])('missing credentials (%s): refused naming the file, exit 1, nothing opened or written', (_n, text) =>
    withCleanEnv({}, async (root) => {
      if (text !== null) writeFileSync(join(root, `.env.${ENV}`), text)
      const r = await reset(root)
      expect(r.code).toBe(1)
      expect(r.err).toEqual([`bootstrap: CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set in .env.${ENV}`])
      expect(r.opened).toBe(0)
      expect(r.writes).toEqual([])
    }),
  )
})
