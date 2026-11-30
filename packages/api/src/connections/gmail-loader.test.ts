import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseGmailConfig, parsePushConfig } from './config.js'
import { deploymentGmailLoader, type GmailLoad } from './gmail-loader.js'

// [[CHN737]] D4 (deployment half), D5: the deployment loader's answer, judged against the parsers and the composition's `pushOn` rule over the same variables.
const CORE = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const PUSH = {
  GMAIL_TOPIC_NAME: 'projects/p/topics/gmail.watch',
  GMAIL_PUSH_SUBSCRIPTION: 'projects/p/subscriptions/gmail.push',
  GMAIL_PUSH_SERVICE_ACCOUNT: 'push@p.iam.gserviceaccount.com',
}
const BASE = { PUBLIC_BASE_URL: 'https://w.test' }
const NAMES = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', ...Object.keys(PUSH)]

/** What the composition computed before the loader: the parsers, and push on only with Gmail, the `GMAIL_SYNC` binding and a parsed push set. */
const parsed = (env: Record<string, string | undefined>, syncBound: boolean) => {
  const gmail = parseGmailConfig(env)
  const push = parsePushConfig(env)
  return {
    config: gmail.config,
    problems: gmail.problems,
    push: push.config,
    pushProblems: push.problems,
    pushOn: gmail.config !== null && syncBound && push.config !== null,
  }
}

const load = (env: Record<string, string | undefined>, syncBound = true): Promise<GmailLoad> =>
  deploymentGmailLoader(env, { syncBound }).load()

afterEach(() => vi.restoreAllMocks())

describe('source: none (D4)', () => {
  it('all five names unset: what the parsers give an empty environment', async () => {
    for (const env of [{}, BASE]) expect(await load(env)).toEqual({ source: 'none', ...parsed(env, true) })
    expect((await load({})).config).toBeNull()
    expect((await load({})).pushOn).toBe(false)
  })
  it('the instance values alone are not a source: the answer is the empty environment’s', async () => {
    const env = { OAUTH_STATE_SECRET: 's', CREDENTIALS_KEY: CORE.CREDENTIALS_KEY, ...BASE }
    expect(await load(env)).toEqual({ source: 'none', ...parsed({}, true) })
  })
  it.each([[''], ['   '], ['\n\t ']])('only blank values (%j) count as unset', async (blank) => {
    const env = Object.fromEntries(NAMES.map((n) => [n, blank]))
    expect(await load(env)).toEqual({ source: 'none', ...parsed(env, true) })
  })
})

describe('source: deployment (D4, D5)', () => {
  it.each(NAMES)('%s alone, non-blank, names the deployment', async (name) => {
    const env = { [name]: 'x' }
    expect(await load(env)).toEqual({ source: 'deployment', ...parsed(env, true) })
  })
  it('the core four with complete push and GMAIL_SYNC bound: configured, pushOn true', async () => {
    const env = { ...CORE, ...PUSH, ...BASE }
    const answer = await load(env, true)
    expect(answer).toEqual({ source: 'deployment', ...parsed(env, true) })
    expect(answer.config).not.toBeNull()
    expect(answer.push).not.toBeNull()
    expect(answer.pushOn).toBe(true)
  })
  it('complete push without the binding: pushOn false, the parsed push kept', async () => {
    const env = { ...CORE, ...PUSH, ...BASE }
    const answer = await load(env, false)
    expect(answer).toEqual({ source: 'deployment', ...parsed(env, false) })
    expect(answer.push).not.toBeNull()
    expect(answer.pushOn).toBe(false)
  })
  it('only the push names: config null with today’s problems, push off', async () => {
    const env = { ...PUSH, ...BASE }
    const answer = await load(env)
    expect(answer).toEqual({ source: 'deployment', ...parsed(env, true) })
    expect(answer.config).toBeNull()
    expect(answer.problems).toEqual([
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'OAUTH_STATE_SECRET',
      'CREDENTIALS_KEY',
    ])
    expect(answer.pushOn).toBe(false)
  })
  it('a client id that is not one, with nothing else: today’s problem names', async () => {
    const env = { GOOGLE_CLIENT_ID: 'not-a-client-id' }
    const answer = await load(env)
    expect(answer).toEqual({ source: 'deployment', ...parsed(env, true) })
    expect(answer.problems).toEqual(['GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'])
  })
  it('two calls return the same object', async () => {
    const loader = deploymentGmailLoader({ ...CORE, ...PUSH, ...BASE }, { syncBound: true })
    const first = await loader.load()
    expect(await loader.load()).toBe(first)
  })
})

describe('the startup notices (P4)', () => {
  const warns = () => {
    const lines: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    return lines
  }
  const lines3 = async (env: Record<string, string | undefined>, syncBound = true) => {
    const lines = warns()
    const loader = deploymentGmailLoader(env, { syncBound })
    await loader.load()
    await loader.load()
    await loader.load()
    return lines
  }
  it('a partial Gmail environment: the config notice, once over three loads, naming no value', async () => {
    expect(await lines3({ ...CORE, CREDENTIALS_KEY: 'not-a-key' })).toEqual([
      '[gmail] Gmail connections are not available: set or fix CREDENTIALS_KEY',
    ])
  })
  it('partial push: one "set or fix" line', async () => {
    expect(await lines3({ ...CORE, GMAIL_TOPIC_NAME: PUSH.GMAIL_TOPIC_NAME })).toEqual([
      '[gmail] push is off: set or fix GMAIL_PUSH_SUBSCRIPTION, GMAIL_PUSH_SERVICE_ACCOUNT, PUBLIC_BASE_URL',
    ])
  })
  it('complete push without the binding, and without Gmail: the reason, once', async () => {
    expect(await lines3({ ...CORE, ...PUSH, ...BASE }, false)).toEqual([
      '[gmail] push is off: the GMAIL_SYNC binding is missing',
    ])
    vi.restoreAllMocks()
    expect(await lines3({ ...PUSH, ...BASE })).toEqual(['[gmail] push is off: Gmail is not configured'])
  })
  it('unconfigured, and fully configured: no line', async () => {
    expect(await lines3({})).toEqual([])
    vi.restoreAllMocks()
    expect(await lines3({ ...CORE, ...PUSH, ...BASE })).toEqual([])
  })
})
