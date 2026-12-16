// [[DX992]] D2, [[DX1052]] D8: a key (and the secret the server made for a subscription) reaches only the stdin of `wrangler secret put`; no webhook secret is put at all. The fake's answers are held to the real operations'
// output schemas, and every `vibase` line the engine runs is parsed by the real client.
import { afterEach, describe, expect, it } from 'vitest'
import {
  accountOperations,
  agents,
  apiKeyOperations,
  createApp,
  openApiPath,
  resourceOperations,
  SURFACES,
  webhookOperations,
} from '@vibase/api'
import { deriveCommands, mergeDocuments } from '../../../../cli/src/derive.js'
import { parseInvocation } from '../../../../cli/src/invoke.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, lead, makeAutomations, SHARED, secretOf } from './test-kit.js'

afterEach(cleanup)

const W = SHARED
const K = secretOf('lead-followup')
const AT = '2026-12-11T11:00:00.000Z'

/** Every place a secret must not be: what was printed and every argument and environment of every child. */
function expectContained(w: AutomationWorld, printed: string[]) {
  expect(w.fake.issued.length).toBeGreaterThan(0)
  const exposed = [
    ...printed,
    ...w.calls.map((c) => c.args.join(' ')),
    ...w.calls.map((c) => JSON.stringify(c.env)),
    ...w.calls.filter((c) => !(c.args[0] === 'secret' && c.args[1] === 'put')).map((c) => c.input ?? ''),
    JSON.stringify(w.builds),
  ].join('\n')
  // [[AGT1045]]: the run's minted key is one of them, except in the one place it belongs: the `vibase` child's `VIBASE_API_KEY`.
  for (const secret of w.fake.issued) expect(exposed).not.toContain(secret)
  const withoutOwnEnv = exposed
    .split(JSON.stringify(w.calls.filter((c) => c.tool === 'vibase').map((c) => c.env.VIBASE_API_KEY)))
    .join('')
  for (const m of w.fake.minted)
    expect(withoutOwnEnv.replaceAll(`"VIBASE_API_KEY":"${m.key}"`, '')).not.toContain(m.key)
}
const printed = (w: AutomationWorld) => [...w.world.out, ...w.world.err]

describe('secrets stay out', () => {
  it('of a first deploy: the key is only the stdin of its secret put, and the server-made subscription secret is put nowhere', async () => {
    const w = makeAutomations([lead()])
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const puts = w.calls.filter((c) => c.args[0] === 'secret' && c.args[1] === 'put')
    expect(puts.map((c) => c.input)).toEqual([w.fake.issued[0]])
    expect(w.fake.issued).toHaveLength(2)
    expect(puts.map((c) => c.args[2])).toEqual([K])
    expectContained(w, printed(w))
  })

  it('of a repair that replaces the key', async () => {
    const w = makeAutomations([lead()])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.fake.workers.delete(W)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.fake.issued).toHaveLength(3)
    expectContained(w, printed(w))
  })

  it('of the exit 3 message when the put of the key fails and wrangler echoes what it was given', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = (c: Call) =>
      c.args[0] === 'secret' && c.args[2] === K
        ? { status: 1, stdout: `read ${c.input}`, stderr: `could not store ${c.input}: refused` }
        : undefined
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(3)
    expect(w.err()).toContain(`put ${K} failed`)
    expect(w.err()).toContain('could not store ***: refused')
    expectContained(w, printed(w))
  })

  it('of the message when vibase fails after printing a record', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = (c: Call) =>
      c.args[0] === 'webhooks' && c.args[1] === 'create'
        ? { status: 0, stdout: '{"secret":"whsec_SECRETVALUE_cut', stderr: '' }
        : undefined
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(3)
    expect(w.err()).toContain('create the subscription failed')
    expect(w.err()).not.toContain('SECRETVALUE')
  })

  it('and the Cloudflare token is masked in a wrangler failure', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = (c: Call) =>
      c.args[0] === 'deploy' ? { status: 1, stdout: '', stderr: `bad token ${c.env.CLOUDFLARE_API_TOKEN}` } : undefined
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(3)
    expect(w.err()).toContain('bad token ***')
  })
})

/** Runs everything the engine can ask of `vibase`, and answers each call with what the fake said. */
async function everyCall(): Promise<{ args: string[]; stdout: string }[]> {
  const w = makeAutomations([lead()])
  const seen: { args: string[]; stdout: string }[] = []
  const run = w.deps.runVibase
  w.deps.runVibase = (args, opts) => {
    const r = run(args, opts)
    if (r.status === 0) seen.push({ args, stdout: r.stdout })
    return r
  }
  const go = async (...argv: string[]) => expect(await runAutomations([...argv, '--yes'], w.deps)).toBe(0)
  await go('deploy')
  const ids = w.ids('lead-followup')
  w.declarations = [lead({ on: ['interaction.updated'], scopes: ['events:read', 'interactions:read'] })]
  await go('deploy')
  w.fake.keys.get(ids.api_key_id)!.revoked_at = AT
  w.fake.workers.get(W)!.secrets.delete(K)
  await go('deploy')
  w.fake.webhooks.get(ids.webhook_id)!.url = 'https://elsewhere.invalid/'
  await go('deploy')
  await go('remove', 'lead-followup')
  return seen
}

describe('the seam is the real client and the real operations', () => {
  const schemas = new Map<string, { parse(v: unknown): unknown; shape?: any }>(
    [
      ...accountOperations(),
      ...resourceOperations(agents),
      ...apiKeyOperations(null),
      ...webhookOperations(null, () => {
        throw new Error('not run')
      }),
    ].map((op) => [op.name.replace(/_/g, '-'), op.response.schema as never]),
  )

  it('every answer of the fake parses against its operation’s output schema', async () => {
    const checked = new Set<string>()
    for (const { args, stdout } of await everyCall()) {
      if (args[0] === 'config') continue
      const name = `${args[0]}.${args[1]!.replace(/-/g, '_').replace(/_/g, '-')}`
      checked.add(name)
      if (args[1] === 'delete') {
        expect(stdout).toBe('')
        continue
      }
      const schema = schemas.get(name)!
      expect(schema, name).toBeDefined()
      if (args[1] === 'list') {
        for (const line of stdout.split('\n').filter(Boolean))
          expect(() => schema.shape.data.element.parse(JSON.parse(line)), name).not.toThrow()
      } else expect(() => schema.parse(JSON.parse(stdout)), name).not.toThrow()
    }
    expect([...checked].sort()).toEqual([
      'agents.create',
      'agents.list',
      'agents.update',
      'api-keys.create',
      'api-keys.list',
      'api-keys.revoke',
      'me.get',
      'webhooks.create',
      'webhooks.delete',
      'webhooks.list',
      'webhooks.update',
    ])
  })

  it('every vibase line parses with the real client, and its body passes the operation’s input schema', async () => {
    const app = createApp({
      workspace: {},
      // Only the documents are asked for: nothing runs an operation.
      storage: () => ({
        kind: 'd1',
        organizationId: '00000000-0000-7000-8000-000000000000',
        authProvider: '',
        authOrgId: '',
        runtime: {
          dialect: 'd1',
          maxSetSize: 0,
          execute: async () => {
            throw new Error('no storage')
          },
        },
      }),
    } as never)
    const docs = []
    for (const s of SURFACES) docs.push({ source: s, doc: await (await app.request(openApiPath(s))).json() })
    const commands = deriveCommands(mergeDocuments(docs))
    const inputs = new Map(
      [
        ...resourceOperations(agents),
        ...apiKeyOperations(null),
        ...webhookOperations(null, () => {
          throw new Error('not run')
        }),
      ].map((op) => [
        op.name.replace(/_/g, '-'),
        (op as { request?: { body?: { parse(v: unknown): unknown } } }).request?.body,
      ]),
    )
    // The two lines a plan prints to turn something back on ([[DX992]] D9).
    const hints = [
      { args: ['agents', 'update', 'an-id', '--no-disabled'], stdout: '' },
      { args: ['webhooks', 'update', 'an-id', '--status', 'active'], stdout: '' },
    ]
    for (const { args } of [...(await everyCall()), ...hints]) {
      // `config get` is a command of the client itself, not of the instance.
      if (args[0] === 'config') continue
      const cmd = commands.find((c) => c.resource === args[0] && c.action === args[1])!
      expect(cmd, args.join(' ')).toBeDefined()
      const inv = await parseInvocation(cmd, args.slice(2), {
        readFile: async () => '',
        readStdin: async () => '',
      })
      const input = inputs.get(`${args[0]}.${args[1]}`)
      if (inv.body !== undefined) expect(() => input!.parse(inv.body), args.join(' ')).not.toThrow()
    }
  })
})
