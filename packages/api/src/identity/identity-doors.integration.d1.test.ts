import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openD1Engine, type Engine } from '../test/engines.js'
import { identityKit, type IdentityKit } from '../test/identity-kit.js'
import type { AddressKind } from '../channels/port.js'
import { PHONE_E164 } from './normalize.js'
import { ensureOwnIdentity, resolveOperation } from './resolve.js'

// [[CORE721]] D14: each door that writes `identities` rows (the resource's create, `identities.resolve`, the own-address ensure) normalises the value itself, called here below the API's own normalisation.
// And D6: the database's `identities_phone_e164` accepts exactly what the code's phone regex accepts.
let e: Engine
let k: IdentityKit
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  k = identityKit(e)
})

const RAW_EMAIL = '  Ori.Ben@Example.COM '
const NON_ASCII = 'Öri@example.com'
const RAW_PHONE = '+1 (415) 555-0100'
const BAD_PHONE = '0415 555 0100'

const doors: ReadonlyArray<{ name: string; write: (kind: AddressKind, value: string) => Promise<unknown> }> = [
  {
    name: 'the identities resource create',
    write: (kind, value) => k.identity({ kind, value, own: true }),
  },
  {
    name: 'identities.resolve',
    write: (kind, value) => k.run((env) => resolveOperation(env, [{ kind, value }])),
  },
  {
    name: 'the own-address ensure',
    write: (kind, value) => k.run((env) => ensureOwnIdentity(env, { kind, value })),
  },
]
const stored = async () => (await e.rows('identities')).map((r) => [r.kind, r.value])
const refusal = async (p: Promise<unknown>) => {
  const err = (await p.then(
    () => undefined,
    (x: unknown) => x,
  )) as { status?: number; code?: string } | undefined
  return [err?.status, err?.code]
}

describe.each(doors)('D14 door: $name', ({ write }) => {
  it('stores a mixed-case email normalised', async () => {
    await write('email', RAW_EMAIL)
    expect(await stored()).toEqual([['email', 'ori.ben@example.com']])
  })
  it('refuses a non-ASCII email with 400 invalid_identity and writes nothing', async () => {
    // a door that builds its statement eagerly throws synchronously; both forms are the same refusal
    expect(await refusal(Promise.resolve().then(() => write('email', NON_ASCII)))).toEqual([400, 'invalid_identity'])
    expect(await stored()).toEqual([])
  })
  it('stores a phone with spaces and punctuation in E.164', async () => {
    await write('phone', RAW_PHONE)
    expect(await stored()).toEqual([['phone', '+14155550100']])
  })
  it('refuses a phone it cannot normalise with 400 invalid_identity and writes nothing', async () => {
    expect(await refusal(Promise.resolve().then(() => write('phone', BAD_PHONE)))).toEqual([400, 'invalid_identity'])
    expect(await stored()).toEqual([])
  })
})

describe('D6: identities_phone_e164 agrees with the code regex on every boundary case', () => {
  it.each([
    ['6 digits', '+123456'],
    ['7 digits', '+1234567'],
    ['15 digits', '+123456789012345'],
    ['16 digits', '+1234567890123456'],
    ['a leading 0 after the +', '+0123456789'],
    ['a missing +', '14155550100'],
    ['a space', '+1 4155550100'],
    ['a letter', '+1415555010a'],
    ['a second +', '+1415555+100'],
  ])('%s', async (_name, value) => {
    const databaseAccepts = await e.insert('identities', { kind: 'phone', value, contact_id: null, own: false }).then(
      () => true,
      (err: Error) => {
        expect(err.message).toContain('identities_phone_e164')
        return false
      },
    )
    expect(databaseAccepts).toBe(PHONE_E164.test(value))
  })
})
