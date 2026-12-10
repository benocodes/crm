// [[DX968]] C1: `setup`'s deploy path (group 3) and its verify (group 7, D6): init's `transactional_email` reaches the full record, the deployed config and the committed file, and the no-email
// statement with the turn-on line prints only without it. A real local D1 pair stands behind the bootstrap step.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { NO_EMAIL_STATEMENT } from '../setup/verify-better-auth.js'
import { COMMITTED_FILE } from './committed-config.js'
import { API_HOST, runSetup, setupWorld, type SetupWorld } from './setup-kit.js'
import { cleanup, SECRETS_TEXT } from './test-kit.js'

const FROM = 'invites@example.com'
const OWNER = 'owner@example.com'
const TURN_ON =
  'to send invitations and password resets by email, set transactional_email.from in vibase.json and run vibase-server redeploy (https://docs.vibase.ai/deployment/sign-in-and-email/#transactional-email)'

let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
beforeEach(async () => {
  await pair.reset()
})
afterEach(() => cleanup())

/** A fresh install from the file `init` writes. */
function fresh(email: { from: string } | undefined): SetupWorld {
  const s = setupWorld({ d1: pair, control: pair.control, secretsText: SECRETS_TEXT })
  writeFileSync(
    s.w.settingsPath,
    `${JSON.stringify(
      {
        env: 'demo',
        stage: 'init',
        api_host: API_HOST,
        auth: 'better-auth',
        owner_email: OWNER,
        ...(email ? { transactional_email: email } : {}),
      },
      null,
      2,
    )}\n`,
  )
  return s
}

describe('3. setup carries it (D3)', () => {
  it('init’s key reaches the full record, the deployed config and the committed file', async () => {
    const s = fresh({ from: FROM })
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    expect(JSON.parse(readFileSync(s.w.settingsPath, 'utf8')).transactional_email).toEqual({ from: FROM })
    const deploy = s.w.wrangler.find((c) => c.args[0] === 'deploy')!
    const committed = parse(readFileSync(join(s.w.folder, COMMITTED_FILE), 'utf8')) as Record<string, any>
    for (const c of [JSON.parse(deploy.configText!), committed]) {
      expect(c.send_email).toEqual([{ name: 'EMAIL' }])
      expect(c.vars.AUTH_EMAIL_FROM).toBe(FROM)
    }
  })
})

describe('7. the off statement prints only when off (D6)', () => {
  const printed = (s: SetupWorld) => s.w.out.map((l) => l.trim())
  it('with the key: neither the no-email statement nor the turn-on line', async () => {
    const s = fresh({ from: FROM })
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    expect(printed(s)).toContain(`MCP: https://${API_HOST}/mcp`)
    expect(s.w.all()).not.toContain(NO_EMAIL_STATEMENT)
    expect(s.w.all()).not.toContain('transactional_email.from')
  })
  it('without it: the statement byte for byte, then the turn-on line', async () => {
    const s = fresh(undefined)
    expect(await runSetup([], s.w.deps), s.w.all()).toBe(0)
    const l = printed(s)
    expect(l).toContain(NO_EMAIL_STATEMENT)
    expect(l[l.indexOf(NO_EMAIL_STATEMENT) + 1]).toBe(TURN_ON)
  })
})
