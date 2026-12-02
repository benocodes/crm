import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { memoryObjectStore } from '../objects/store.js'
import { FakeChannel } from '../test/channels.js'
import { ensureConnection } from '../test/capture-kit.js'
import { openD1Engine, SEED_AT, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'
import type { FormIngress } from '../forms/ingress-read.js'
import type { FormAnswer, FormSubmissionInput } from '../forms/map-submission.js'
import { captureFormSubmission } from '../forms/submission.js'
import { captureMessages, type PipelineContext } from './pipeline.js'
import type { CaptureParticipant } from './capture.js'

// [[CORE810]] D17 (810.2, 810.3): every writer stores every role's display name on `interaction_participants.name`, stripped as capture strips
// it ([[AGT588]] D4), then trimmed, cut to 500 and blank as null; the first of a duplicate (role, address) keeps its name. D1 only.
const NOW = '2026-12-02T10:00:00.000Z'
const C1 = { id: '0190b2c4-0000-7000-8000-0000000000c1' }
const HIDE = `​‮${String.fromCodePoint(0xe0041)}`
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  await ensureConnection(e.binding, e, C1.id)
})

const ctx = (): PipelineContext => ({
  binding: e.binding,
  organizationId: e.organizationId,
  actorId: e.userId,
  objects: memoryObjectStore(),
  streams: nodeStreams(),
  clock: () => new Date(NOW),
  newId: () => uuidv7(new Date(NOW)),
  randomBytes: (k) => crypto.getRandomValues(new Uint8Array(k)),
})
const email = (value: string, role: CaptureParticipant['role'], name?: string) => ({
  kind: 'email' as const,
  value,
  role,
  ...(name === undefined ? {} : { name }),
})
const capture = async (participants: ReturnType<typeof email>[]) => {
  await captureMessages(ctx(), new FakeChannel([{ providerMessageId: 'm1', participants }]), C1, ['m1'], {})
}
/** The stored participants as `${role}:${address} -> name`, read through the identity each row points at. */
const stored = async (): Promise<Record<string, string | null>> => {
  const identities = new Map((await e.rows('identities')).map((i) => [i.id, String(i.value)]))
  return Object.fromEntries(
    (await e.rows('interaction_participants')).map((p) => [
      `${p.role}:${identities.get(p.identity_id)}`,
      (p.name as string | null) ?? null,
    ]),
  )
}

describe('mail capture stores a name for every role', () => {
  it('From, To and Cc display names are each stored on their own row', async () => {
    await capture([
      email('jane@acme.test', 'from', 'Jane Roe'),
      email('bob@acme.test', 'to', 'Bob Poe'),
      email('cc@acme.test', 'cc', 'Cee See'),
    ])
    expect(await stored()).toEqual({
      'from:jane@acme.test': 'Jane Roe',
      'to:bob@acme.test': 'Bob Poe',
      'cc:cc@acme.test': 'Cee See',
    })
  })
  it('an address with no phrase stores null; a blank or whitespace phrase stores null', async () => {
    await capture([
      email('jane@acme.test', 'from'),
      email('bob@acme.test', 'to', '   '),
      email('cc@acme.test', 'cc', ''),
    ])
    expect(await stored()).toEqual({ 'from:jane@acme.test': null, 'to:bob@acme.test': null, 'cc:cc@acme.test': null })
  })
  it('a 600-character phrase is cut to 500, and an astral character at the boundary leaves no lone half', async () => {
    await capture([
      email('jane@acme.test', 'from', 'n'.repeat(600)),
      // one BMP letter, then astral characters: unit 500 falls inside a surrogate pair
      email('bob@acme.test', 'to', `a${'😀'.repeat(400)}`),
    ])
    const s = await stored()
    expect(s['from:jane@acme.test']).toBe('n'.repeat(500))
    const cut = s['to:bob@acme.test']!
    // unit 500 falls between the halves of the 250th emoji: the cut keeps `a` and 249 whole emoji, nothing else (no replacement character)
    expect(cut).toBe(`a${'😀'.repeat(249)}`)
    expect(cut.startsWith('a😀')).toBe(true)
  })
  it('a phrase with invisible characters is stored stripped, equal to the contact name capture derives', async () => {
    await capture([email('jane@acme.test', 'from', `Jane${HIDE} Roe`), email('bob@acme.test', 'to', `Bob${HIDE}`)])
    const s = await stored()
    expect(s).toEqual({ 'from:jane@acme.test': 'Jane Roe', 'to:bob@acme.test': 'Bob' })
    const contacts = (await e.rows('contacts')).map((c) => c.name).sort()
    expect(contacts).toEqual(['Bob', 'Jane Roe'])
  })
  it('the same address twice in one role keeps the first one name', async () => {
    await capture([
      email('jane@acme.test', 'from', 'Jane'),
      email('bob@acme.test', 'to', 'First Bob'),
      email('bob@acme.test', 'to', 'Second Bob'),
    ])
    expect((await stored())['to:bob@acme.test']).toBe('First Bob')
  })
  it('the same address in two roles may carry two names (810.3)', async () => {
    await capture([email('jane@acme.test', 'from', 'Jane'), email('jane@acme.test', 'to', 'J. Roe')])
    expect(await stored()).toEqual({ 'from:jane@acme.test': 'Jane', 'to:jane@acme.test': 'J. Roe' })
  })
})

describe('a form submission stores the submitter name on the from participant', () => {
  let n = 0
  const seedForm = async (nameField: string | null): Promise<FormIngress> => {
    n++
    const id = `0190b2c4-0000-7000-8000-0000000f${String(n).padStart(4, '0')}`
    await e.insert('principals', { id, kind: 'agent', created_at: SEED_AT })
    await e.insert('agents', { id, name: `Form agent ${n}`, scopes: [] })
    await e.insert('forms', {
      id,
      name: `Website ${n}`,
      public_id: `frm_${String(n).padStart(26, 'b')}`,
      enabled: true,
      email_field: 'email',
      phone_field: null,
      name_field: nameField,
      consent_text: null,
    })
    return {
      form_id: id,
      name: `Website ${n}`,
      enabled: true,
      allowed_origins: ['https://site.test'],
      email_field: 'email',
      phone_field: null,
      name_field: nameField,
      consent_text: null,
      challenge: 'turnstile',
    }
  }
  const submit = (form: FormIngress, fields: FormAnswer[]) => {
    const input: FormSubmissionInput = {
      form,
      public_id: 'frm_x',
      fields,
      consent_given: false,
      anonymous_id: null,
      origin: 'https://site.test',
      content_type: 'application/json',
      received_at: NOW,
      submission_id: uuidv7(new Date(NOW)),
    }
    return captureFormSubmission(ctx(), input)
  }
  it('with a mapped name field the from row carries it (stripped); without one it is null', async () => {
    await submit(await seedForm('name'), [
      { name: 'email', value: 'lead@site.test' },
      { name: 'name', value: `Lea${HIDE} Dee` },
    ])
    expect(await stored()).toEqual({ 'from:lead@site.test': 'Lea Dee' })
    await e.reset()
    await submit(await seedForm(null), [{ name: 'email', value: 'plain@site.test' }])
    expect(await stored()).toEqual({ 'from:plain@site.test': null })
  })
})
