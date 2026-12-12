// [[OPS307]] D9, D10 on `vibase-server owner-reset`: the shared suite (refusals and targeting, the reset link, the no-owner invitation), then what only this front-end has: its arguments, its exit codes,
// the question and its place in the help text. Settings and secrets are real files; the instance's databases are the two local D1s behind the kit's `openD1`.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runInstance, INSTANCE_HELP } from './main.js'
import { runOwnerReset } from './owner-reset.js'
import { SERVER_HELP_NEEDLES, serverHelpProblems } from '../../../release/src/help-assertions.js'
import { ownerResetSuite, SECRET, BASE, type Driver, type RunOptions } from '../owner-reset.suite.js'
import { SECRETS_TEXT, cleanup, controlSettings, makeWorld } from './test-kit.js'

// [[OPS735]]: the secrets Better Auth is composed with are recorded for the shared suite (`vi.mock` is hoisted above every import).
vi.mock('@vibase/auth', async (importOriginal) =>
  (await import('../owner-reset.composed.js')).recordingAuth(await importOriginal()),
)

afterEach(() => cleanup())

/** The names and text of every file under a directory. */
function filesUnder(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => statSync(join(dir, f)).isFile())
    .map((f) => `${f}\n${readFileSync(join(dir, f), 'utf8')}`)
    .join('\n')
}

function world(o: RunOptions) {
  const r = o.record ?? {}
  const provider = r.provider ?? 'better-auth'
  const vars: Record<string, string> = {
    AUTH_PROVIDER: provider === 'none' ? '' : provider,
    ...(r.baseUrl === null ? {} : { PUBLIC_BASE_URL: r.baseUrl ?? BASE }),
  }
  const settings = controlSettings({ vars, ...(r.control === false ? { control_d1: undefined } : {}) })
  const secrets = r.secret === null ? SECRETS_TEXT : `${SECRETS_TEXT}AUTH_SECRET=${r.secret ?? SECRET}\n`
  return makeWorld({
    terminal: o.answers !== undefined,
    answers: o.answers,
    processEnv: o.env,
    settings,
    secretsText: secrets,
    openD1: async () => ({ d1: o.crm, control: o.control, dispose: async () => {} }),
  })
}

const driver: Driver = {
  refused: 2,
  failed: 3,
  async run(o) {
    const w = world(o)
    const argv = [...(o.email ? ['--email', o.email] : []), ...(o.dryRun ? ['--dry-run'] : [])]
    const code = await runOwnerReset(argv, w.deps)
    return {
      code,
      out: w.out,
      err: w.err,
      asked: w.asked.map((a) => ({ prompt: a.prompt, out: a.out })),
      files: [w.config, w.tmpRoot].map(filesUnder).join('\n'),
    }
  },
}
ownerResetSuite('vibase-server owner-reset', () => driver, { dryRun: true, question: true })

describe('vibase-server owner-reset: arguments and exit codes', () => {
  const go = async (argv: string[], env: Record<string, string | undefined> = {}) => {
    const w = makeWorld({
      settings: controlSettings({ vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE } }),
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET}\n`,
      processEnv: env,
      openD1: async () => {
        throw new Error('the databases must not be opened')
      },
    })
    const code = await runOwnerReset(argv, w.deps)
    return { code, text: w.all(), w }
  }

  it('an unknown flag is refused, --env and --settings included (the folder names the instance, DX956 D11), and each refusal is exit 2 with the usage', async () => {
    for (const argv of [['--bogus'], ['--env', 'demo'], ['--settings', '/x/vibase.json']]) {
      const r = await go(argv, {})
      expect(r.code, argv.join(' ')).toBe(2)
      expect(r.text).toContain('vibase-server owner-reset')
    }
  })

  it('OPS493 D1: CONFIRM_REMOTE is not needed: a real run opens the databases (and a set one is not a substitute for --yes)', async () => {
    const r = await go([], {})
    expect(r.text).not.toMatch(/CONFIRM_REMOTE/)
    expect(r.w.openD1Calls).toHaveLength(1)
  })

  it('no vibase.json in the folder or above is refused naming the lookup', async () => {
    const w = makeWorld({ settings: null })
    expect(await runOwnerReset([], w.deps)).toBe(2)
    expect(w.all()).toContain('no vibase.json in this folder or above')
  })

  it('a secrets file group- or world-readable is refused (mode 644) and AUTH_SECRET is never printed on any failure', async () => {
    const w = makeWorld({
      settings: controlSettings({ vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE } }),
      secretsMode: 0o644,
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET}\n`,
    })
    expect(await runOwnerReset([], w.deps)).toBe(2)
    expect(w.all()).not.toContain(SECRET)
  })

  it('the databases are opened with the instance settings and the two Cloudflare values only', async () => {
    const opened: unknown[] = []
    const w = makeWorld({
      settings: controlSettings({ vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: BASE } }),
      secretsText: `${SECRETS_TEXT}AUTH_SECRET=${SECRET}\n`,
      openD1: async (o) => {
        opened.push(o)
        throw new Error('stop here')
      },
    })
    expect(await runOwnerReset(['--email', 'a@x.test'], w.deps)).toBe(2)
    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ remoteBindings: true, persist: false })
    expect(Object.keys((opened[0] as { env: object }).env).sort()).toEqual([
      'CI',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'HOME',
      'PATH',
      'WRANGLER_SEND_METRICS',
    ])
    expect(w.all()).not.toContain(SECRET)
  })
})

describe('6. help and routing', () => {
  it('INSTANCE_HELP lists owner-reset [--email <owner>]', () => {
    expect(INSTANCE_HELP).toContain('vibase-server owner-reset [--email <owner>]')
    expect(INSTANCE_HELP).toMatch(/--dry-run/)
    expect(INSTANCE_HELP).toMatch(/Exit 0[\s\S]*2[\s\S]*3/)
  })
  it("release:check's help assertions pass on the real help text, and each one names what it misses (a help without owner-reset fails)", () => {
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
    expect(
      serverHelpProblems(
        INSTANCE_HELP.replace('vibase-server owner-reset [--email <owner>]', 'vibase-server owner-reset'),
      ),
    ).toEqual(['owner-reset [--email <owner>] [--dry-run] [--yes]'])
    expect(serverHelpProblems('')).toHaveLength(SERVER_HELP_NEEDLES.length)
    expect(serverHelpProblems(`${INSTANCE_HELP}\nNeeds CONFIRM_REMOTE=1. No prompts.`)).toEqual([
      'no CONFIRM_REMOTE',
      'no "No prompts"',
    ])
    expect(serverHelpProblems(INSTANCE_HELP.replace(/ \[--yes\]/g, ''))).toHaveLength(
      SERVER_HELP_NEEDLES.filter((n) => n.pattern.source.includes('\\[--yes\\]')).length,
    )
  })
  it('runInstance routes owner-reset to the command (a missing --env is its refusal, not "unknown command")', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runInstance(['owner-reset'], {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env: {},
    })
    expect(code).toBe(2)
    expect(err.join('')).toContain('vibase-server owner-reset')
    expect(err.join('')).not.toContain('unknown command')
  })
})
