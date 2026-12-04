import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { AT, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE882]] group 5 ([[CORE875]] D29, 882.7; 876.20): a connection's identity, and the text of executions.
let kit: ErasureKit
let person: string
let mine: string
let own: string
const PERSON = 'ann@person.test'
const SHOUTED = 'ANN@Person.TEST'
const OUTSIDER = 'bob@other.test'

beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  ;({ own } = await kit.reset())
  person = await kit.contact('Ann')
  mine = await kit.identity(PERSON, { contact_id: person })
})

async function connection(identity_id: string, over: Record<string, unknown> = {}) {
  const row = await kit.e.insert('connections', {
    id: uuidv7(),
    provider: 'google',
    account_id: `sub-${uuidv7()}`,
    identity_id,
    owner_id: kit.e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: AT,
    ...over,
  })
  return row.id as string
}
const connections = async () => (await kit.classify(person)).blockers.connections
const blocking = (identity_id: string, ...ids: string[]) =>
  sorted(ids).map((connection_id) => ({ identity_id, connection_id }))

describe("a connection's identity (D29)", () => {
  it('no connection, no blocker', async () => {
    expect((await kit.classify(person)).blockers).toEqual({ archived_references: [], connections: [] })
  })

  it.each<[string, Record<string, unknown>]>([
    ['a connected', {}],
    ['a suspended', { status: 'suspended' }],
    ['a reauth_required', { status: 'reauth_required' }],
    ['a disconnected (soft-deleted)', { deleted_at: AT }],
  ])('%s connection blocks, named by its id', async (_name, over) => {
    const id = await connection(mine, over)
    expect(await connections()).toEqual(blocking(mine, id))
  })

  it('a soft-deleted identity and one of a merged-away contact count', async () => {
    const gone = await kit.identity('gone@person.test', { contact_id: person, deleted_at: AT })
    const old = await kit.identity('old@person.test', { contact_id: await kit.merged(person, 'Ann old') })
    const a = await connection(gone)
    const b = await connection(old)
    expect(await connections()).toEqual(
      [...blocking(gone, a), ...blocking(old, b)].sort((x, y) => (x.identity_id < y.identity_id ? -1 : 1)),
    )
  })

  it('every connection of one identity is named', async () => {
    const a = await connection(mine)
    const b = await connection(mine, { deleted_at: AT })
    expect(await connections()).toEqual(blocking(mine, a, b))
  })

  it("an own identity on a connection is not the person's: no blocker", async () => {
    await connection(own)
    await kit.mail([PERSON, 'owner@vibase.test'])
    const c = await kit.classify(person)
    expect(c.team.map((t) => t.identity_id)).toEqual([own])
    expect(c.blockers.connections).toEqual([])
  })
})

describe("executions' result and error message (876.20)", () => {
  const executions = async () => (await kit.classify(person)).kept_counts.action_executions
  const done = (result: unknown) => kit.execution({ status: 'done', done_at: AT, result })
  const failed = (error_message: string) =>
    kit.execution({ status: 'failed', done_at: AT, error_code: 'bounced', error_message })

  it('an execution naming the person only in its result is counted, in another case', async () => {
    await done({ accepted: [SHOUTED] })
    expect(await executions()).toBe(1)
  })

  it('an execution naming the person only in its error message is counted, in another case', async () => {
    await failed(`550 ${SHOUTED} rejected`)
    expect(await executions()).toBe(1)
  })

  it('one that mentions another address in either is not', async () => {
    await done({ accepted: [OUTSIDER] })
    await failed(`550 ${OUTSIDER} rejected`)
    expect(await executions()).toBe(0)
  })
})
