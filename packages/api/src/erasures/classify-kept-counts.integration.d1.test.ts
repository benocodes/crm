import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, openErasureKit, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE876]] group 5 ([[CORE875]] D6, 876.5): what is kept, counted.
let kit: ErasureKit
let person: string
let mine: string
let outsider: string
const PERSON = 'ann@person.test'
const OUTSIDER = 'bob@other.test'
const SHOUTED = 'ANN@Person.TEST'

beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
  person = await kit.contact('Ann')
  mine = await kit.identity(PERSON, { contact_id: person })
  outsider = await kit.identity(OUTSIDER, { contact_id: await kit.contact('Bob') })
})
const counts = async () => (await kit.classify(person)).kept_counts

describe('action requests that name the person', () => {
  it('by contact_id, a merged-away contact included', async () => {
    await kit.request({ contact_id: person })
    await kit.request({ contact_id: await kit.merged(person, 'Ann old') })
    expect((await counts()).action_requests).toBe(2)
  })

  const decided = () => ({ status: 'rejected', decided_by: kit.e.userId, decided_at: AT })
  it.each<[string, () => Record<string, unknown>]>([
    ['arguments', () => ({ arguments: { to: [SHOUTED] } })],
    ['edited_arguments', () => ({ ...decided(), edited_arguments: { to: SHOUTED } })],
    ['evidence', () => ({ evidence: [{ type: 'message', id: SHOUTED }] })],
    ['reason', () => ({ reason: `reply to ${SHOUTED} today` })],
    ['decision_reason', () => ({ ...decided(), decision_reason: `not ${SHOUTED}` })],
    ['target_summary', () => ({ target_summary: `Send to ${SHOUTED}` })],
    ['dedup_key', () => ({ dedup_key: `send:${SHOUTED}` })],
  ])('by an identity value inside %s, in another case', async (_column, values) => {
    await kit.request(values())
    expect((await counts()).action_requests).toBe(1)
  })

  it('by the value of a soft-deleted identity of a non-email kind', async () => {
    await kit.identity('+4915112345678', { kind: 'phone', contact_id: person, deleted_at: AT })
    await kit.request({ arguments: { number: '+4915112345678' } })
    expect((await counts()).action_requests).toBe(1)
  })

  it('counts one request once, and not one naming a different address', async () => {
    await kit.request({ contact_id: person, arguments: { to: PERSON }, reason: PERSON })
    await kit.request({ arguments: { to: OUTSIDER }, reason: 'ann@person.example' })
    await kit.request({ contact_id: await kit.contact('Cid') })
    expect((await counts()).action_requests).toBe(1)
  })
})

describe('executions that name the person', () => {
  it('the execution of such a request, even when it names nobody itself', async () => {
    const request = await kit.request({ arguments: { to: SHOUTED } })
    await kit.execution({ action_request_id: request })
    await kit.execution({ action_request_id: await kit.request({ arguments: { to: OUTSIDER } }) })
    expect(await counts()).toMatchObject({ action_requests: 1, action_executions: 1 })
  })

  it('by a value inside its arguments or its resolution, in another case, with no request', async () => {
    await kit.execution({ arguments: { to: SHOUTED } })
    await kit.execution({ resolution: { to: [SHOUTED] } })
    await kit.execution({ arguments: { to: OUTSIDER }, resolution: { to: [OUTSIDER] } })
    expect(await counts()).toMatchObject({ action_requests: 0, action_executions: 2 })
  })
})

describe('conversations with others', () => {
  it('counts each thread and each logged interaction once, and none only between them and the team', async () => {
    const first = await kit.mail([PERSON, OUTSIDER])
    await kit.mail([OUTSIDER, PERSON], { reply: first })
    await kit.mail([PERSON, OUTSIDER])
    await kit.mail([PERSON, 'owner@vibase.test'])
    await kit.logged([mine, outsider])
    await kit.logged([mine])
    const c = await kit.classify(person)
    expect(c.kept_counts).toEqual({ action_requests: 0, action_executions: 0 })
    expect(c.kept.map((r) => r.type)).toEqual(['interactions', 'threads', 'threads'])
  })
})
