import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, type D1Binding } from '@vibase/storage'
import { runNextJob } from '../jobs/job-runner.js'
import { r2ObjectStore } from '../objects/store.js'
import { createApp } from '../rest/app.js'
import {
  OWNER,
  OLIVE,
  PAT,
  PAT_ALT,
  dumpAll,
  erase,
  interrupting,
  isCommit,
  openEngineKit,
  queueErasure,
  seedHeavyPerson,
} from '../test/erasure-engine-kit.js'
import { EXTEND, type ErasureKit } from '../test/erasure-kit.js'
import { requests } from '../test/erasure-request-kit.js'
import { fakeR2Bucket } from '../test/objects.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CORE906]] ([[CORE875]] D31): a kept connection embeds its blocked senders in its events; the erasure's chunk (4) scrubs those that name the person.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
}, 60_000)
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const call = async (method: string, path: string, body?: unknown) => {
  const app = createApp({
    storage: () => kit.e.binding as D1Binding,
    userAuthenticator: fakeUserAuthenticator(),
    definitions: kit.definitions.definitions,
    extend: EXTEND,
  })
  const token = mintTestUserToken({
    userId: kit.e.userId,
    organizationId: kit.e.organizationId,
    role: 'owner',
    scopes: ['connections:read', 'connections:write', 'blocked_senders:read', 'blocked_senders:write', 'events:read'],
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}

let n = 0
async function connection(): Promise<string> {
  n++
  const identity = await kit.identity(`box-${n}@vibase.test`, { own: true })
  const row = await kit.e.insert('connections', {
    provider: 'google',
    account_id: `sub-${n}`,
    identity_id: identity,
    owner_id: kit.e.userId,
    status: 'active',
    granted_scopes: ['openid'],
    connected_at: SEED_AT,
  })
  const id = row.id as string
  for (const label of ['INBOX', 'SENT'])
    await kit.e.insert('connection_capture_labels', { connection_id: id, label_id: label })
  return id
}

type Entry = { kind: 'address' | 'domain'; value: string }
const address = (value: string): Entry => ({ kind: 'address', value })

/** One `connections.update` on the owner's session; answers the id of the `connection.updated` it wrote. */
async function patch(id: string, body: unknown): Promise<string> {
  const res = await call('PATCH', `/meta/v1/connections/${id}`, body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const rows = await kit.all(
    "select id from events where resource_id = ? and type = 'connection.updated' order by seq desc limit 1",
    id,
  )
  return rows[0]!.id as string
}
const block = (id: string, ...entries: Entry[]) => patch(id, { blocked_senders: entries })

const disconnect = async (id: string) =>
  expect((await call('DELETE', `/meta/v1/connections/${id}`)).status).toBeLessThan(300)

const connectionEvents = (id: string) => kit.all('select * from events where resource_id = ? order by seq', id)

const eventById = async (id: string) => (await kit.all('select * from events where id = ?', id))[0]!

async function expectScrubbed(ids: readonly string[]) {
  const listed = await call('GET', '/api/v1/events?limit=200')
  expect(listed.status, JSON.stringify(listed.body)).toBe(200)
  const visible = new Set((listed.body.data as { id: string }[]).map((e) => e.id))
  for (const id of ids) {
    const row = await eventById(id)
    expect([row.before, row.after], id).toEqual([null, null])
    expect(row.scrubbed_at, id).not.toBeNull()
    expect(visible.has(id), id).toBe(false)
    expect((await call('GET', `/api/v1/events/${id}`)).status, id).toBe(404)
  }
}

/** Unchanged, and still read by id: the positive control of `expectScrubbed`'s 404. */
async function expectUntouched(before: readonly Record<string, unknown>[]) {
  for (const was of before) {
    expect(await eventById(was.id as string)).toEqual(was)
    expect((await call('GET', `/api/v1/events/${was.id as string}`)).status).toBe(200)
  }
}

async function person() {
  const contact = await kit.contact('Pat Person')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(PAT_ALT, { contact_id: contact })
  await kit.identity(OLIVE)
  return contact
}

describe('the scrub matches the entry, structurally', () => {
  it('scrubs every event holding the person’s address entry, before or after, and no other', async () => {
    const contact = await person()
    const box = await connection()
    const domain: Entry = { kind: 'domain', value: 'person.test' }
    const otherOnly = await block(box, address(OLIVE))
    const withDomain = await block(box, address(OLIVE), domain)
    const added = await block(box, address(OLIVE), domain, address(PAT))
    const standing = await patch(box, { capture_labels: ['INBOX'] })
    const lifted = await block(box, address(OLIVE), domain)
    const later = await patch(box, { capture_labels: ['SENT'] })
    // The API refuses an address as a domain, so a domain entry holding that very value is written directly: only the kind tells them apart.
    const domainWithValue = '00000000-0000-7000-8000-00000000d0d0'
    await kit.all(
      'insert into events (id, created_at, type, resource_type, resource_id, actor_id, "before", "after") values (?, ?, ?, ?, ?, ?, null, ?)',
      domainWithValue,
      SEED_AT,
      'connection.updated',
      'connection',
      box,
      kit.e.userId,
      JSON.stringify({ blocked_senders: [{ kind: 'domain', value: PAT }] }),
    )
    const kept = await Promise.all([otherOnly, withDomain, later, domainWithValue].map(eventById))
    const id = await queueErasure(kit, contact)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    await expectScrubbed([added, standing, lifted])
    await expectUntouched(kept)
    expect(await kit.all('select * from purge_staged')).toEqual([])
  })

  it('an instance-wide entry scrubs no connection event and writes none', async () => {
    const contact = await person()
    const box = await connection()
    await block(box, address(OLIVE))
    await kit.blocked(PAT)
    const was = await connectionEvents(box)
    await erase(kit, await queueErasure(kit, contact))
    expect(await connectionEvents(box)).toEqual(was)
    expect(await kit.all("select * from blocked_senders where value = ?", PAT)).toEqual([])
  })

  it('takes the rows a chunk at a time and ends with no event naming the person, across two addresses', async () => {
    const contact = await person()
    const box = await connection()
    const first = await block(box, address(PAT), address(PAT_ALT))
    await block(box, address(PAT_ALT))
    await erase(kit, await queueErasure(kit, contact), { chunkSize: 1 })
    await expectScrubbed([first])
    const left = await kit.all(
      'select id from events where scrubbed_at is null and (instr(coalesce("before", \'\') || coalesce("after", \'\'), ?) or instr(coalesce("before", \'\') || coalesce("after", \'\'), ?))',
      PAT,
      PAT_ALT,
    )
    expect(left).toEqual([])
  })
})

describe('the new connection.updated', () => {
  it('one for each live connection that lost a live entry or had an event scrubbed, none for any other', async () => {
    const contact = await person()
    // Lost a live entry, and has events.
    const live = await connection()
    await block(live, address(OLIVE), address(PAT))
    // Lost a live entry, with no event of its own.
    const silent = await connection()
    await kit.blocked(PAT, { connection_id: silent })
    // Only a lifted entry, but its history held it.
    const onlyLifted = await connection()
    await block(onlyLifted, address(PAT))
    await block(onlyLifted)
    // Only a lifted entry and no event naming it.
    const quiet = await connection()
    await kit.blocked(PAT_ALT, { connection_id: quiet, deleted_at: SEED_AT })
    // Disconnected.
    const gone = await connection()
    const goneAdded = await block(gone, address(PAT))
    await disconnect(gone)
    // Untouched.
    const other = await connection()
    await block(other, address(OLIVE))

    const all = [live, silent, onlyLifted, quiet, gone, other]
    const before = new Map<string, number>()
    for (const box of all) before.set(box, (await connectionEvents(box)).length)
    const untouched = await connectionEvents(other)
    const goneEvents = (await connectionEvents(gone)).map((e) => e.id as string)
    const id = await queueErasure(kit, contact)
    await erase(kit, id)

    const added = async (box: string) => (await connectionEvents(box)).slice(before.get(box))
    for (const box of [live, silent, onlyLifted]) {
      const rows = await added(box)
      expect(rows.map((r) => [r.type, r.actor_id, r.before, r.scrubbed_at])).toEqual([
        ['connection.updated', kit.e.user2Id.toLowerCase(), null, null],
      ])
      const after = JSON.parse(rows[0]!.after as string)
      expect(after.id).toBe(box)
      expect(after.blocked_senders).toEqual(box === live ? [address(OLIVE)] : [])
      expect(rows[0]!.after as string).not.toContain(PAT)
    }
    for (const box of [quiet, gone, other]) expect(await added(box)).toEqual([])
    expect(await connectionEvents(other)).toEqual(untouched)
    // The disconnected one is scrubbed only: the block and the disconnection both held the entry.
    expect(goneEvents).toContain(goneAdded)
    await expectScrubbed(goneEvents)
  })
})

const GUARDED = ['connections', 'blocked_senders', 'events', 'erasures', 'purge_staged', 'identities', 'contacts']

describe('drift between the chunk’s read and its commit', () => {
  const setup = async () => {
    const contact = await person()
    const box = await connection()
    const added = await block(box, address(PAT), address(OLIVE))
    return { contact, box, added, id: await queueErasure(kit, contact) }
  }

  async function refused(id: string, interfere: () => Promise<unknown>) {
    let left!: Awaited<ReturnType<typeof dumpAll>>
    const { binding, state } = interrupting(kit, isCommit, async () => {
      await interfere()
      left = await dumpAll(kit, GUARDED)
    })
    await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
    expect(state.fired).toBe(true)
    expect(await dumpAll(kit, GUARDED)).toEqual(left)
  }

  it('a connections.update on an affected connection aborts the unit; the re-run scrubs what is then there', async () => {
    const s = await setup()
    let changed = ''
    await refused(s.id, async () => {
      changed = await patch(s.box, { capture_labels: ['SENT'] })
    })
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
    await expectScrubbed([s.added, changed])
  })

  // D16: a block of the address added after the request is judged by value like the one that stood: it is removed, and its events are scrubbed.
  it('a block of the address lifted and added again after the request is erased with the rest', async () => {
    const s = await setup()
    const lifted = await block(s.box, address(OLIVE))
    let again = ''
    await refused(s.id, async () => {
      again = await block(s.box, address(OLIVE), address(PAT))
    })
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
    expect(await kit.all('select id from blocked_senders where value = ?', PAT)).toEqual([])
    await expectScrubbed([s.added, lifted, again])
    const live = await connectionEvents(s.box)
    const last = live.at(-1)!
    expect(JSON.parse(last.after as string).blocked_senders).toEqual([address(OLIVE)])
  })
})

describe('no visible event names the person', () => {
  it('erasures.create driven to done over the heaviest person with a mailbox block and an instance-wide block', async () => {
    const { contact } = await seedHeavyPerson(kit)
    const box = await connection()
    await block(box, address(PAT))
    await patch(box, { capture_labels: ['INBOX'] })
    const instance = await call('POST', '/meta/v1/blocked-senders', { kind: 'address', value: PAT })
    expect(instance.status, JSON.stringify(instance.body)).toBe(201)
    const naming = async () =>
      (
        await kit.all(
          `select type, resource_id from events where scrubbed_at is null
             and (instr(lower(coalesce("before", '') || coalesce("after", '')), ?)
               or instr(lower(coalesce("before", '') || coalesce("after", '')), ?)
               or instr(lower(coalesce("before", '') || coalesce("after", '')), ?))`,
          PAT,
          'pat person',
          '"pat ',
        )
      ).map((r) => r.type as string)
    expect(await naming()).not.toEqual([])

    const api = requests(kit)
    const res = await api.create(await api.asked(contact))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const objects = r2ObjectStore(fakeR2Bucket())
    let outcome = ''
    for (let i = 0; i < 200 && outcome !== 'done'; i++)
      outcome = (
        await runNextJob({ binding: kit.e.binding as D1Binding, objects, definitions: kit.definitions })
      ).outcome
    expect(outcome).toBe('done')
    expect(await naming()).toEqual([])
    expect(await kit.all('select id from blocked_senders where value = ?', PAT)).toEqual([])
    expect(await kit.all('select id from identities where value = ?', PAT)).toEqual([])
    expect(await kit.all('select id from identities where value = ?', OWNER)).toHaveLength(1)
  }, 120_000)
})
