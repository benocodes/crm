import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runStatus } from './status.js'
import { controlStdout, countsFacts, crmStdout, isReadOnlySql, sweepReadOf } from '../sweep-counts-kit.js'
import {
  ACCOUNT,
  bindingOf,
  captureHealthBody,
  CONTROL_ALL,
  controlSettings,
  cleanup,
  makeWorld,
  mkTmp,
  NO_TRACKER_JSON,
  packageLine,
  TOKEN,
  trackerJson,
  validSettings,
  crmOnly,
  crmCallsOf,
  type World,
  type WorldOptions,
} from './test-kit.js'

afterEach(cleanup)
let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)
const healthRes = (version: string) => () =>
  new Response(JSON.stringify({ ...HEALTH, version }), { status: 200, headers: { 'content-type': 'application/json' } })
const status = async (o: WorldOptions & { version?: string; argv?: string[] } = {}) => {
  const w = makeWorld({ health: healthRes(o.version ?? '0.1.0'), ...o })
  return { w, code: await runStatus(o.argv ?? [], w.deps) }
}
/** The fake runner saw only the tracker read: `d1 execute ... --command select ...`, no write command, no `--env`. */
const onlyTrackerReads = (w: World) => {
  for (const c of crmCallsOf(w.wrangler)) {
    expect(c.args.slice(0, 2)).toEqual(['d1', 'execute'])
    expect(c.args.join(' ')).toMatch(/--command select name from d1_migrations/i)
    expect(c.args).toContain('--remote')
    expect(c.args).toContain('-c')
    expect(c.args).not.toContain('--env')
    expect(c.args.join(' ')).not.toMatch(/migrations apply|deploy|secret|versions/)
  }
}

describe('D15 status', () => {
  it('equal version and current migrations: exit 0, never CONFIRM_REMOTE, only the tracker read', async () => {
    const { w, code } = await status()
    expect(code).toBe(0)
    expect(w.deps.env.CONFIRM_REMOTE).toBeUndefined()
    expect(crmCallsOf(w.wrangler)).toHaveLength(1)
    onlyTrackerReads(w)
    expect(w.out.join('\n')).toMatch(/0\.1\.0/)
    expect(w.out.join('\n')).toMatch(/migrations: current \(2 applied, 2 expected\)/)
    expect(w.err).toEqual([])
    expect(readdirSync(w.tmpRoot)).toEqual([])
  })

  it('OPS240 P1: prints the package line as vibase-server/<version> (<commit>), before the plan', async () => {
    const { w } = await status()
    expect(w.out[0]).toBe(packageLine(w.pkg.dir))
    expect(w.out.join('\n')).not.toMatch(/package: vibase /)
  })

  it('an older live version prints the plan (both versions, the pending names in order) and exits 1', async () => {
    const { w, code } = await status({
      version: '0.0.9',
      runner: crmOnly(() => ({ status: 0, stdout: trackerJson([]), stderr: '' })),
    })
    expect(code).toBe(1)
    const out = w.out.join('\n')
    expect(out).toMatch(/0\.0\.9/)
    expect(out).toMatch(/0\.1\.0/)
    expect(out.indexOf('0001_a.sql')).toBeGreaterThan(-1)
    expect(out.indexOf('0002_b.sql')).toBeGreaterThan(out.indexOf('0001_a.sql'))
    onlyTrackerReads(w)
  })

  it('equal version but a pending migration exits 1', async () => {
    const { w, code } = await status({
      runner: crmOnly(() => ({ status: 0, stdout: trackerJson(['0001_a.sql']), stderr: '' })),
    })
    expect(code).toBe(1)
    expect(w.out.join('\n')).toMatch(/migrations: behind/)
    expect(w.out.join('\n')).toMatch(/0002_b\.sql/)
  })

  it('no tracker table: migrations unknown, exit 1 (CORE61 D7)', async () => {
    const { w, code } = await status({ runner: crmOnly(() => ({ status: 1, stdout: NO_TRACKER_JSON, stderr: '' })) })
    expect(code).toBe(1)
    expect(w.out.join('\n')).toMatch(/migrations: unknown/)
  })

  it('a non-semver live version prints the note and exits 1', async () => {
    const { w, code } = await status({ version: 'dev' })
    expect(code).toBe(1)
    expect(w.out.join('\n')).toMatch(/dev.*not a release version/)
  })

  it('a refusal exits 2 and prints one line on stderr naming the cause', async () => {
    const { w, code } = await status({ settings: validSettings({ extra: 1 }) })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/vibase-server status: .*extra/)
    expect(w.wrangler).toEqual([])
  })
  it('a newer live version exits 2', async () => {
    const { code } = await status({ version: '9.9.9' })
    expect(code).toBe(2)
  })

  it('--rollback is not accepted (it was replaced by redeploy, OPS487 D6); neither are --env and --settings (DX956 D11); no call is made', async () => {
    for (const argv of [['--rollback'], ['--env', 'demo'], ['--settings', '/x/vibase.json']]) {
      const { w, code } = await status({ argv })
      expect(code).toBe(2)
      expect(w.err.join('\n')).toMatch(/--env|--settings|--rollback/)
      expect(w.fetchUrls).toEqual([])
      expect(w.wrangler).toEqual([])
    }
  })

  it('--secrets-file reads that file', async () => {
    const w = makeWorld({ health: healthRes('0.1.0') })
    // the default location is moved away: only the flags can find the files
    const moved = { ...w.deps, env: { ...w.deps.env, XDG_CONFIG_HOME: '/nonexistent' } }
    expect(await runStatus([], moved)).toBe(2)
    expect(await runStatus(['--secrets-file', w.secretsPath], moved)).toBe(0)
  })
})

describe('D10 secrets are never printed', () => {
  const leaks = (w: World) => {
    const text = w.all()
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(ACCOUNT)
    for (const c of w.wrangler) {
      expect(c.configText ?? '').not.toContain(TOKEN)
      expect(c.configText ?? '').not.toContain(ACCOUNT)
      expect(c.args.join(' ')).not.toContain(TOKEN)
    }
  }
  it('reach the wrangler child environment and nothing else', async () => {
    const { w, code } = await status({ processEnv: { CLERK_SECRET_KEY: 'sk_live_nope' } })
    expect(code).toBe(0)
    const env = w.wrangler[0]!.env
    expect(env.CLOUDFLARE_API_TOKEN).toBe(TOKEN)
    expect(env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT)
    expect(Object.keys(env).sort()).toEqual([
      'CI',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'HOME',
      'PATH',
      'WRANGLER_SEND_METRICS',
    ])
    leaks(w)
  })
  it('process env wins for the two names', async () => {
    const { w, code } = await status({ processEnv: { CLOUDFLARE_API_TOKEN: 'process-token-1' } })
    expect(code).toBe(0)
    expect(w.wrangler[0]!.env.CLOUDFLARE_API_TOKEN).toBe('process-token-1')
    expect(w.wrangler[0]!.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT)
  })
  it('a wrangler failure that echoes its whole environment prints no secret', async () => {
    const { w, code } = await status({
      runner: (_a, env) => ({
        status: 1,
        stdout: JSON.stringify(env),
        stderr: `failed with env ${JSON.stringify(env)} token=${env.CLOUDFLARE_API_TOKEN}`,
      }),
    })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/wrangler d1 execute failed/)
    leaks(w)
    expect(readdirSync(w.tmpRoot)).toEqual([])
  })
  it('a refusal for the secrets file mode prints no secret', async () => {
    const { w, code } = await status({ secretsMode: 0o644 })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/demo\.env/)
    leaks(w)
  })
  it('the generated config as wrangler saw it holds no secret value', async () => {
    const { w } = await status()
    expect(w.wrangler[0]!.configText).toContain('vault-demo')
    leaks(w)
  })
})

describe('P4 refusal mapping', () => {
  it('worker "vb" in the settings file exits 2 with resolveTarget\'s message, not an internal error', async () => {
    const { w, code } = await status({ settings: validSettings({ worker: 'vb' }) })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toMatch(/vibase-server status: unknown env demo/)
    expect(readdirSync(w.tmpRoot)).toEqual([])
  })
  it('a missing CLOUDFLARE value refuses even when HOME holds a wrangler login', async () => {
    const home = mkTmp('ops234-home-')
    mkdirSync(join(home, '.wrangler', 'config'), { recursive: true })
    writeFileSync(join(home, '.wrangler', 'config', 'default.toml'), 'oauth_token = "stored-login-token"\n')
    for (const secretsText of [
      'CLOUDFLARE_ACCOUNT_ID=e2e-acct-0000\n',
      'CLOUDFLARE_API_TOKEN=e2e-token-SECRET-0000\n',
    ]) {
      const { w, code } = await status({ secretsText, processEnv: { HOME: home } })
      expect(code).toBe(2)
      expect(w.err.join('\n')).toMatch(/CLOUDFLARE_(ACCOUNT_ID|API_TOKEN) is not set/)
      expect(w.wrangler).toEqual([])
    }
  })
})

// [[CORE289]] P6 on `vibase-server status`: the sweep's pending counts after the control database's migration diff, `[control] ` prefixed, read-only, never changing the exit code.
describe('CORE289 sweep counts', () => {
  const f = countsFacts()
  const run = async (o: { fail?: boolean; behind?: boolean; control?: boolean } = {}) => {
    const { w, code } = await status({
      ...(o.control === false ? {} : { settings: controlSettings() }),
      runner: (args) => {
        const kind = sweepReadOf(args)
        if (kind)
          return o.fail
            ? { status: 1, stdout: '', stderr: 'wrangler exploded' }
            : { status: 0, stdout: kind === 'control' ? controlStdout(f.control) : crmStdout(f.crm), stderr: '' }
        const names =
          bindingOf(args) === 'CONTROL_DB' ? CONTROL_ALL : o.behind ? ['0001_a.sql'] : ['0001_a.sql', '0002_b.sql']
        return { status: 0, stdout: trackerJson(names), stderr: '' }
      },
    })
    return { w, code }
  }
  it('prints both counts after the control diff, [control] prefixed; exit 0 on a current instance and 1 on a behind one', async () => {
    const { w, code } = await run()
    expect(code).toBe(0)
    const lines = w.out.filter((l) => l.startsWith('[control] sweep:'))
    expect(lines).toEqual([
      '[control] sweep: 1 subject(s) pending revocation',
      '[control] sweep: 1 orphan account(s) pending deletion',
    ])
    const at = (l: string) => w.out.findIndex((x) => x.startsWith(l))
    expect(at('[control] sweep:')).toBeGreaterThan(at('[control] migrations:'))
    expect(at('[control] sweep:')).toBeLessThan(at('[crm] migrations:'))
    expect((await run({ behind: true })).code).toBe(1)
  })
  it('every command issued is a read', async () => {
    const { w } = await run()
    for (const c of w.wrangler)
      expect(isReadOnlySql(c.args[c.args.indexOf('--command') + 1]!), c.args.join(' ')).toBe(true)
  })
  it('an unreadable count prints unavailable with the exit code unchanged', async () => {
    const { w, code } = await run({ fail: true })
    expect(code).toBe(0)
    expect(w.out).toContain('[control] sweep: counts unavailable')
    expect((await run({ fail: true, behind: true })).code).toBe(1)
  })
})

describe('DX961: the folder’s pinned version beside the live one', () => {
  const withPin = (pin: string | null) => async (o: { version: string }) => {
    const w = makeWorld({ health: healthRes(o.version) })
    if (pin !== null)
      writeFileSync(join(w.folder, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': pin } }))
    const code = await runStatus([], w.deps)
    return { w, code }
  }
  it('prints the pin and the live version, also when they differ', async () => {
    for (const [pin, live] of [
      ['0.1.0', '0.1.0'],
      ['0.4.2', '0.1.0'],
      ['/abs/vibase-server-d1-0.6.0.tgz', '0.0.9'],
    ] as const) {
      const { w } = await withPin(pin)({ version: live })
      const out = w.out.join('\n')
      expect(out, `${pin} / ${live}`).toContain(`pinned: @vibase/server-d1 ${pin} in ${w.folder}/package.json`)
      expect(out, `${pin} / ${live}`).toContain(`live: version ${live}`)
    }
  })
  it('a folder with no package.json (or no such dependency) says none, and still runs', async () => {
    const { w, code } = await withPin(null)({ version: '0.1.0' })
    expect(code).toBe(0)
    expect(w.out.join('\n')).toContain(`pinned: none (${w.folder}/package.json has no @vibase/server-d1 dependency)`)
  })
})
