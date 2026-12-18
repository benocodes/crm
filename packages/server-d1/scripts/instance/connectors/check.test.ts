// CHN1066 group 5 (D7, D8): every static refusal, one case each, on what the reader found; and all problems of a folder come back together.
import { describe, expect, it } from 'vitest'
import { checkConnectors, type RawConnector } from './check.js'

const VERSION = '0.9.0'
const raw = (id: string, over: Record<string, unknown> = {}): RawConnector => ({
  file: `connectors/${id}.ts`,
  stem: id,
  hasDefault: true,
  kind: 'vibase.connector',
  version: 1,
  id,
  provider: { kind: 'vibase.provider', version: 1, id: 'acme', fingerprint: 'p1' },
  channels: ['email'],
  capabilities: ['capture'],
  handlers: { connect: true, inject: true },
  workflows: [],
  ...over,
})
const handlers = (...names: string[]) => Object.fromEntries(['connect', ...names].map((n) => [n, true]))

describe('CHN1066 D7 refusals, declaration shape', () => {
  it('passes a valid connector', () => {
    expect(checkConnectors([raw('acme-mail')], VERSION)).toEqual([])
  })
  const CASES: [string, RawConnector, RegExp[]][] = [
    ['no default export', raw('a', { hasDefault: false }), [/no default export/]],
    [
      'a default export that is not a connector declaration',
      raw('a', { kind: 'vibase.automation' }),
      [/not a defineConnector declaration/],
    ],
    ['an unknown contract version', raw('a', { version: 2 }), [/version 2/, /install @vibase\/connector@0\.9\.0/]],
    [
      'a provider that is not a provider declaration',
      raw('a', { provider: { id: 'acme' } }),
      [/provider is not a defineProvider declaration/],
    ],
    ['a channel outside core vocabulary', raw('a', { channels: ['form'] }), [/channel "form"/, /email/]],
    ['no channels', raw('a', { channels: [] }), [/at least one channel/]],
    [
      'a capability outside the list',
      raw('a', { capabilities: ['capture', 'teleport'] }),
      [/capability "teleport"/, /capture, send, bulk_send, delivery_events/],
    ],
    ['no capabilities', raw('a', { capabilities: [] }), [/at least one capability/]],
    [
      'send without a send handler',
      raw('a', { capabilities: ['send'], handlers: handlers() }),
      [/capability send needs a send handler/],
    ],
    [
      'bulk_send without a send handler',
      raw('a', { capabilities: ['bulk_send'], handlers: handlers() }),
      [/capability bulk_send needs a send handler/],
    ],
    [
      'capture with neither inject nor handle',
      raw('a', { capabilities: ['capture'], handlers: handlers() }),
      [/capture needs an inject or a handle handler/],
    ],
    ['no connect handler', raw('a', { handlers: { inject: true } }), [/needs a connect handler/]],
  ]
  it.each(CASES)('%s', (_name, c, says) => {
    const problems = checkConnectors([c], VERSION)
    expect(problems.length).toBeGreaterThan(0)
    for (const re of says) expect(problems.join('\n')).toMatch(re)
    expect(problems.every((p) => p.includes(c.file))).toBe(true)
  })
  it('capture with only a handle handler, and send with a send handler, pass', () => {
    expect(checkConnectors([raw('a', { handlers: handlers('handle') })], VERSION)).toEqual([])
    expect(
      checkConnectors([raw('a', { capabilities: ['send', 'bulk_send'], handlers: handlers('send') })], VERSION),
    ).toEqual([])
  })
})

describe('CHN1066 D7 refusals, malformed fields', () => {
  it.each([
    ['receives that is a string', 'x'],
    ['a where that is not an object of string lists', { where: { platform: 'tiktok' } }],
  ])('%s', (_n, receives) => {
    expect(checkConnectors([raw('a', { receives })], VERSION).join('\n')).toMatch(/its receives must be/)
  })
  it('a provider id that breaks the pattern', () => {
    const p = checkConnectors(
      [raw('a', { provider: { kind: 'vibase.provider', version: 1, id: 'Bad_Id', fingerprint: 'p' } })],
      VERSION,
    )
    expect(p.join('\n')).toMatch(/its provider id "Bad_Id" does not match/)
  })
  it('a workflows entry that is not a class', () => {
    expect(checkConnectors([raw('a', { workflows: [null] })], VERSION).join('\n')).toMatch(/workflows must be classes/)
  })
})

describe('CHN1066 D7 refusals, ids and names', () => {
  it('an id that is not the file name', () => {
    const p = checkConnectors([raw('a', { id: 'b' })], VERSION)
    expect(p.join('\n')).toMatch(/connectors\/a\.ts.*id "b".*"a"/)
  })
  it.each(['Bad', '1x', 'a_b', 'a'.repeat(33)])('an id that breaks the pattern: %s', (id) => {
    const p = checkConnectors([raw(id)], VERSION)
    expect(p.join('\n')).toMatch(/id "/)
    expect(p.join('\n')).toMatch(/\^\[a-z\]\[a-z0-9-\]\{0,31\}\$/)
  })
  it('two connectors with one id name both files', () => {
    const p = checkConnectors([raw('a'), raw('b', { id: 'a' })], VERSION).join('\n')
    expect(p).toMatch(/connectors\/a\.ts/)
    expect(p).toMatch(/connectors\/b\.ts/)
    expect(p).toMatch(/both declare the id "a"/)
  })
  it('two different provider declarations with one provider id name both files', () => {
    const p = checkConnectors(
      [raw('a'), raw('b', { provider: { kind: 'vibase.provider', version: 1, id: 'acme', fingerprint: 'p2' } })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(/provider "acme"/)
    expect(p).toMatch(/connectors\/a\.ts.*connectors\/b\.ts/)
  })
  it('the same provider declaration in two connectors is fine', () => {
    expect(checkConnectors([raw('a'), raw('b', { receives: undefined })], VERSION)).toEqual([])
  })
  it.each(['google', 'gmail', 'form'])('a connector id that is the built-in name %s', (id) => {
    expect(checkConnectors([raw(id)], VERSION).join('\n')).toMatch(new RegExp(`id "${id}" is a built-in name`))
  })
  it.each(['google', 'gmail', 'form'])('a provider id that is the built-in name %s', (id) => {
    const p = checkConnectors(
      [raw('a', { provider: { kind: 'vibase.provider', version: 1, id, fingerprint: 'p' } })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(new RegExp(`provider id "${id}" is a built-in name`))
  })
})

describe('CHN1066 D7 and D8 refusals, claims', () => {
  const zernio = (id: string, where?: Record<string, string[]>) =>
    raw(id, {
      provider: { kind: 'vibase.provider', version: 1, id: 'zernio', fingerprint: 'z' },
      receives: where ? { where } : {},
    })
  it("the spec's example: dms and tiktok pass", () => {
    expect(
      checkConnectors(
        [
          zernio('zernio-dms', { platform: ['whatsapp', 'instagram'] }),
          zernio('zernio-tiktok', { platform: ['tiktok'] }),
        ],
        VERSION,
      ),
    ).toEqual([])
  })
  it('a bare zernio beside either is refused, naming both and the fix', () => {
    const p = checkConnectors([zernio('zernio'), zernio('zernio-tiktok', { platform: ['tiktok'] })], VERSION).join('\n')
    expect(p).toMatch(/connectors\/zernio\.ts/)
    expect(p).toMatch(/connectors\/zernio-tiktok\.ts/)
    expect(p).toMatch(/receive the same events/)
    expect(p).toMatch(/disjoint/)
  })
  it('each intersecting pair is refused', () => {
    const p = checkConnectors([zernio('a'), zernio('b'), zernio('c')], VERSION)
    expect(p.filter((l) => /receive the same events/.test(l))).toHaveLength(3)
  })
  it('connectors of two providers are never compared', () => {
    const other = raw('other', {
      provider: { kind: 'vibase.provider', version: 1, id: 'other', fingerprint: 'o' },
      receives: {},
    })
    expect(checkConnectors([zernio('a'), other], VERSION)).toEqual([])
  })
  it('a connector with no receives claims nothing', () => {
    expect(
      checkConnectors(
        [zernio('a'), raw('b', { provider: { kind: 'vibase.provider', version: 1, id: 'zernio', fingerprint: 'z' } })],
        VERSION,
      ),
    ).toEqual([])
  })
})

describe('CHN1066 D7 refusals, Workflow class names', () => {
  it('a class name another connector also exports', () => {
    const p = checkConnectors(
      [raw('a', { workflows: ['SyncWorkflow'] }), raw('b', { workflows: ['SyncWorkflow'] })],
      VERSION,
    ).join('\n')
    expect(p).toMatch(/Workflow class SyncWorkflow/)
    expect(p).toMatch(/connectors\/a\.ts.*connectors\/b\.ts/)
  })
  it.each(['GmailSyncWorkflow', 'JobWorkflow'])('core class %s', (name) => {
    expect(checkConnectors([raw('a', { workflows: [name] })], VERSION).join('\n')).toMatch(
      new RegExp(`Workflow class ${name} is core's`),
    )
  })
  it('distinct names pass', () => {
    expect(
      checkConnectors([raw('a', { workflows: ['AWorkflow'] }), raw('b', { workflows: ['BWorkflow'] })], VERSION),
    ).toEqual([])
  })
})

describe('CHN1066 D7 every problem of the folder is reported together', () => {
  it('two broken connectors give both problems, not the first only', () => {
    const p = checkConnectors([raw('a', { channels: ['form'] }), raw('b', { capabilities: ['teleport'] })], VERSION)
    expect(p.some((l) => l.includes('connectors/a.ts'))).toBe(true)
    expect(p.some((l) => l.includes('connectors/b.ts'))).toBe(true)
  })
  it('one connector with two problems gives both', () => {
    const p = checkConnectors([raw('a', { channels: ['form'], capabilities: ['teleport'] })], VERSION)
    expect(p.length).toBeGreaterThanOrEqual(2)
  })
})
