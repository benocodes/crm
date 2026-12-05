import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK } from '../test/engines.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import {
  RUN_AT,
  dumpAll,
  erase,
  erasureRow,
  openEngineKit,
  queueErasure,
  world,
  OWNER,
  PAT,
  TABLES,
  type Dump,
} from '../test/erasure-engine-kit.js'
import { ERASURE_CHUNK_MESSAGES, ERASURE_CHUNK_SIZE, ErasureRefused } from './engine.js'

// [[CORE878]] group 5 ([[CORE875]] D16): resumption, what the driver writes of the record, and what one chunk costs.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

/**
 * The database after a run, comparable across two seedings of the same scenario: every generated id and key becomes its place in the database as it was
 * before the run, an id the run made becomes `<new>`, and a clock the run did not set `<t>`. Rows are sorted: chunks of other sizes write in another order.
 */
function comparable(before: Dump, after: Dump): string {
  const generated =
    /[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}|(?:Subject|Preview) \d+|(?<=[mt]-)\d+/g
  const tokens = new Map<string, string>()
  for (const rows of Object.values(before))
    for (const [found] of JSON.stringify(rows).matchAll(generated))
      if (!tokens.has(found)) tokens.set(found, `<${tokens.size}>`)
  const clock = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(after).map(([table, rows]) => [
        table,
        rows
          .map((row) =>
            JSON.stringify(table === 'events' ? { ...row, id: null, seq: null } : row)
              .replace(generated, (found) => tokens.get(found) ?? '<new>')
              .replace(clock, (at) => (at === RUN_AT ? at : '<t>')),
          )
          .sort(),
      ]),
    ),
    null,
    1,
  )
}

async function scenario() {
  const w = await world(kit)
  const id = await w.queue()
  return { w, id, before: await dumpAll(kit) }
}

/** The engine's binding, recording each batch's statements and their values. */
function recorded() {
  const real = kit.e.d1!
  const seen = new WeakMap<object, { sql: string; values: unknown[] }>()
  const batches: { sql: string; values: unknown[] }[][] = []
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          seen.set(bound, { sql: query, values })
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    batch: (statements: D1PreparedLike[]) => {
      batches.push(statements.map((s) => seen.get(s) ?? { sql: '', values: [] }))
      return real.batch(statements)
    },
  }
  const binding = d1Binding(d1, {
    organizationId: kit.e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  }) as D1Binding
  return { binding, batches }
}

/** One chunk at a time until nothing is left; each call's phase. */
async function stepwise(id: string, chunkSize: number) {
  const phases: string[] = []
  for (let phase = ''; phase !== 'rows_done'; ) {
    phase = (await erase(kit, id, { chunkSize, maxChunks: 1 })).phase
    phases.push(phase)
    expect(phases.length).toBeLessThan(40)
  }
  return phases
}

describe('resumption', () => {
  it('a run stopped after any number of chunks and run again ends as one run does', async () => {
    const whole = await scenario()
    await erase(kit, whole.id, { chunkSize: 100 })
    const expected = comparable(whole.before, await dumpAll(kit))
    expect(expected).toContain('"erasure_objects"')
    for (const chunkSize of [1, 2]) {
      const parts = await scenario()
      await stepwise(parts.id, chunkSize)
      expect(comparable(parts.before, await dumpAll(kit)), `chunkSize ${chunkSize}`).toBe(expected)
    }
  })

  it('goes in the order of D16, and stops at maxChunks', async () => {
    const { id, before } = await scenario()
    expect(await erase(kit, id, { maxChunks: 0 })).toEqual({ phase: 'conversations' })
    expect(await dumpAll(kit)).toEqual(before)
    const phases = await stepwise(id, 1)
    expect(phases.join()).toMatch(
      /^(conversations,)+(messages,)+(records,)+(listed,)+(unlinked,)*(interactions,)+(person,)+rows_done$/,
    )
  })

  it('running again after nothing is left writes nothing', async () => {
    const { id } = await scenario()
    await erase(kit, id)
    const done = await dumpAll(kit)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    expect(await dumpAll(kit)).toEqual(done)
  })

  it('never runs a finished erasure, and refuses an unknown one', async () => {
    const { id } = await scenario()
    await kit.all("update erasures set status = 'done', counts = '{}', finished_at = ? where id = ?", RUN_AT, id)
    const before = await dumpAll(kit)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    await expect(erase(kit, '0192f000-0000-7000-8000-00000000dead')).rejects.toBeInstanceOf(ErasureRefused)
    expect(await dumpAll(kit)).toEqual(before)
  })
})

describe('the record', () => {
  it('the engine writes no column but progress', async () => {
    const { id } = await scenario()
    const was = await erasureRow(kit, id)
    const { binding, batches } = recorded()
    await erase(kit, id, {}, binding)
    const now = await erasureRow(kit, id)
    expect({ ...now, progress: was.progress }).toEqual(was)
    expect(JSON.parse(now.progress as string)).toMatchObject({ conversations_done: true, records_done: true })
    const writes = batches.flat().filter((s) => /^\s*(update|insert into|delete from) "erasures"/i.test(s.sql))
    expect(writes.length).toBeGreaterThan(0)
    for (const s of writes) expect(s.sql).toMatch(/^update "erasures" set "progress" = \? where/)
  })
})

/**
 * The most batches one call of one chunk sends, by the phase it starts in: [[CHN868]]'s stage slice is 21 queries, of which a purge's rows call takes 4.
 */
const BATCHES: Record<string, number> = {
  conversations: 8,
  messages: 8,
  records: 12,
  listed: 12,
  unlinked: 10,
  interactions: 10,
  references: 10,
  person: 10,
}

/** [[CORE878]]'s world and what chunks (2), (4) and (5) meet: records of every kind, survivors that refer to the person, a merge tombstone. */
async function everything() {
  const w = await world(kit)
  const company = await kit.company('Acme')
  const deal = await kit.deal('Big')
  const tombstone = await kit.merged(w.contact, 'Pat Old')
  const note = await kit.note()
  await kit.link(['contacts', w.contact], ['notes', note])
  const kept = await kit.note()
  await kit.link(['contacts', w.contact], ['notes', kept])
  await kit.link(['deals', deal], ['notes', kept])
  await kit.link(['deals', deal], ['threads', w.formed.threadId])
  await kit.task({ contact__c: w.contact })
  await kit.task({ contact__c: tombstone, company__c: company })
  const contract = await kit.custom('contracts__c', { signer: w.contact })
  await kit.custom('projects__c', { contract, company, contact: w.contact })
  await kit.custom('projects__c', { contact: w.contact, second: tombstone })
  await kit.blocked(PAT)
  await kit.request({ contact_id: tombstone })
  await kit.link(['contacts', tombstone], ['deals', deal])
  const id = await w.queue()
  const { person } = await kit.classify(w.contact)
  return {
    id,
    contactIds: [w.contact, tombstone],
    identityIds: person.identities.map((i) => i.id),
    before: await dumpAll(kit, EVERYTHING),
  }
}
const EVERYTHING = [...TABLES, 'companies', 'deals', 'tasks', 'contracts__c', 'projects__c', 'blocked_senders']

describe('one run over everything', () => {
  it('ends at rows_done with nothing of the person left anywhere', async () => {
    const s = await everything()
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
    const theirs = JSON.stringify([...s.contactIds, ...s.identityIds])
    const left = async (sql: string) =>
      (await kit.all(sql.replaceAll('?', '(select value from json_each(?1))'), theirs)).length
    expect(await left('select id from contacts where id in ? or merged_into_id in ?')).toBe(0)
    expect(await left('select id from identities where id in ? or contact_id in ?')).toBe(0)
    expect(await left('select id from interaction_participants where identity_id in ?')).toBe(0)
    expect(await left('select id from associations where deleted_at is null and (a_id in ? or b_id in ?)')).toBe(0)
    expect(await left('select id from action_requests where contact_id in ?')).toBe(0)
    expect(await left('select id from tasks where contact__c in ?')).toBe(0)
    expect(await left('select id from companies where contact__c in ?')).toBe(0)
    expect(await left('select id from contracts__c where signer in ?')).toBe(0)
    expect(await left('select id from projects__c where contact in ? or second in ?')).toBe(0)
    expect(await left('select id from events where resource_id in ? and scrubbed_at is null')).toBe(0)
    expect(await kit.all('select * from blocked_senders')).toEqual([])
    expect(await kit.all('select * from purge_staged')).toEqual([])
  })

  it('stopped after any number of chunks and run again, ends in the same rows and events', async () => {
    const whole = await everything()
    await erase(kit, whole.id, { chunkSize: 100 })
    const expected = comparable(whole.before, await dumpAll(kit, EVERYTHING))
    for (const chunkSize of [1, 2]) {
      const parts = await everything()
      await stepwise(parts.id, chunkSize)
      expect(comparable(parts.before, await dumpAll(kit, EVERYTHING)), `chunkSize ${chunkSize}`).toBe(expected)
    }
  }, 120_000)
})

describe('what one chunk costs', () => {
  /** A person with more team-only threads, marked messages and logged interactions than one chunk takes. */
  async function heavy() {
    await kit.reset()
    const contact = await kit.contact('Pat Person')
    const pat = await kit.identity(PAT, { contact_id: contact })
    const olive = await kit.identity('olive@out.test')
    const company = await kit.company('Acme')
    const marked: { type: string; id: string }[] = []
    for (let t = 0; t < ERASURE_CHUNK_SIZE + 1; t++) {
      const first = await kit.mail([PAT, OWNER], { attachments: 2 })
      for (let m = 0; m < 4; m++) await kit.mail([OWNER, PAT], { reply: first })
      marked.push({ type: 'messages', id: (await kit.mail(['olive@out.test', PAT])).messageId })
      await kit.logged([pat, olive])
      // Chunks (2), (4) and (5): records of the person, survivors that refer to them, a tombstone each.
      const note = await kit.note()
      await kit.link(['contacts', contact], ['notes', note])
      await kit.task({ contact__c: contact })
      await kit.task({ contact__c: contact, company__c: company })
      const contract = await kit.custom('contracts__c', { signer: contact })
      await kit.custom('projects__c', { contract, company })
      await kit.blocked(PAT, { deleted_at: RUN_AT })
      await kit.request({ contact_id: contact })
      await kit.merged(contact, `Pat ${t}`)
      const listed = await kit.note()
      await kit.link(['contacts', contact], ['notes', listed])
      await kit.link(['companies', company], ['notes', listed])
      marked.push({ type: 'notes', id: listed })
    }
    return queueErasure(kit, contact, { erased_from_review: marked })
  }

  it('a chunk of the chosen size is as many batches and statements as a chunk of one, none near D1 limits', async () => {
    const shape = async (chunkSize: number) => {
      const id = await heavy()
      const seen: Record<string, number[]> = {}
      for (let i = 0; i < 400; i++) {
        const { binding, batches } = recorded()
        const [phase] = [(await erase(kit, id, { chunkSize, maxChunks: 0 })).phase]
        if (phase === 'rows_done') break
        await erase(kit, id, { chunkSize, maxChunks: 1 }, binding)
        // What is next (the record, then the selections, then chunk (2)'s judgement), the chunk's reads and commit, and what is next again.
        expect(batches.length, phase).toBeLessThanOrEqual(BATCHES[phase]!)
        seen[phase] = batches.map((b) => b.length)
        for (const statement of batches.flat()) {
          // D1's limit on a statement's text.
          expect(statement.sql.length).toBeLessThanOrEqual(100_000)
          expect(statement.values.length).toBeLessThanOrEqual(100)
          for (const value of statement.values) expect(String(value).length).toBeLessThan(200_000)
        }
      }
      return seen
    }
    const one = await shape(1)
    const full = await shape(ERASURE_CHUNK_SIZE)
    expect(Object.keys(full).sort()).toEqual([
      'conversations',
      'interactions',
      'listed',
      'messages',
      'person',
      'records',
      'references',
      'unlinked',
    ])
    // Chunk (2) updates and deletes per table, so only the tables a chunk holds change its statements: no phase sends more at ten than the schema allows.
    for (const phase of ['conversations', 'messages', 'interactions', 'unlinked'])
      expect(full[phase], phase).toEqual(one[phase])
  }, 240_000)
})

describe('a conversations chunk is bounded by messages (878.18)', () => {
  let contact: string
  beforeEach(async () => {
    await kit.reset()
    contact = await kit.contact('Pat Person')
    await kit.identity(PAT, { contact_id: contact })
    await kit.identity('olive@out.test')
  })

  /** A captured thread of `size` messages: the first captured, the rest copies of its rows. */
  async function thread(size: number, addresses = [PAT, OWNER]) {
    const first = await kit.mail(addresses)
    const copies = Array.from({ length: size - 1 }, () => ({ message: uuidv7(), interaction: uuidv7() }))
    const [message] = await kit.all('select * from messages where id = ?', first.messageId)
    const [interaction] = await kit.all('select * from interactions where id = ?', first.interactionId)
    const participants = await kit.all(
      'select * from interaction_participants where interaction_id = ?',
      first.interactionId,
    )
    const [source] = await kit.all('select * from message_sources where message_id = ?', first.messageId)
    if (copies.length > 0) {
      await kit.bulk(
        'messages',
        copies.map((c) => ({ ...message, id: c.message, external_id: c.message, content_key: c.message })),
      )
      await kit.bulk(
        'interactions',
        copies.map((c) => ({ ...interaction, id: c.interaction, message_id: c.message })),
      )
      await kit.bulk(
        'interaction_participants',
        copies.flatMap((c) => participants.map((p) => ({ ...p, id: uuidv7(), interaction_id: c.interaction }))),
      )
      await kit.bulk(
        'message_sources',
        copies.map((c) => ({ ...source, id: uuidv7(), message_id: c.message, provider_message_id: c.message })),
      )
    }
    return first
  }

  const messagesLeft = async () => Number((await kit.all('select count(*) as n from messages'))[0]!.n)

  /** How many messages each chunk removed, and that each cost four batches with no statement near a limit. */
  async function chunks(id: string, bound: (values: string[]) => void = () => {}) {
    const removed: number[] = []
    for (let phase = ''; phase !== 'rows_done' && removed.length < 20; ) {
      const before = await messagesLeft()
      const { binding, batches } = recorded()
      phase = (await erase(kit, id, { maxChunks: 1 }, binding)).phase
      const gone = before - (await messagesLeft())
      if (gone === 0) continue
      removed.push(gone)
      expect(batches.length).toBeLessThanOrEqual(BATCHES.conversations!)
      for (const statement of batches.flat()) {
        expect(statement.values.length).toBeLessThanOrEqual(100)
        for (const value of statement.values) expect(String(value).length).toBeLessThan(200_000)
        bound(statement.values.map(String))
      }
    }
    return removed
  }

  it('takes one 100-message thread a chunk', async () => {
    for (let t = 0; t < 3; t++) await thread(100)
    expect(ERASURE_CHUNK_MESSAGES).toBeLessThan(100)
    expect(await chunks(await queueErasure(kit, contact))).toEqual([100, 100, 100])
    expect(await messagesLeft()).toBe(0)
  }, 120_000)

  it('takes whole threads while their messages fit the cap, the cap itself included', async () => {
    const half = Math.floor(ERASURE_CHUNK_MESSAGES / 2)
    // Three threads that together are one message over: whichever two go first fit, in whatever order they are selected.
    for (let t = 0; t < 2; t++) await thread(half)
    await thread(ERASURE_CHUNK_MESSAGES - half)
    const id = await queueErasure(kit, contact)
    const removed = await chunks(id)
    expect(removed).toHaveLength(2)
    expect(Math.max(...removed)).toBeLessThanOrEqual(ERASURE_CHUNK_MESSAGES)
    expect(removed.reduce((a, b) => a + b)).toBe(ERASURE_CHUNK_MESSAGES + half)
  }, 120_000)

  it('two threads that fill the cap exactly go in one chunk', async () => {
    await thread(ERASURE_CHUNK_MESSAGES - 1)
    await thread(1)
    expect(await chunks(await queueErasure(kit, contact))).toEqual([ERASURE_CHUNK_MESSAGES])
  })

  it('bounds the marked messages by the size of the threads they are read with', async () => {
    const marked: Awaited<ReturnType<typeof thread>>[] = []
    for (let t = 0; t < 3; t++) marked.push(await thread(100, ['olive@out.test', PAT]))
    const id = await queueErasure(kit, contact, {
      erased_from_review: marked.map((m) => ({ type: 'messages', id: m.messageId })),
    })
    // No statement of a chunk names two of the three threads: the others are not read.
    const named = (value: string) => marked.filter((m) => value.includes(m.threadId)).length
    let most = 0
    const removed = await chunks(id, (values) => (most = Math.max(most, ...values.map(named))))
    expect(removed).toEqual([1, 1, 1])
    expect(most).toBe(1)
  }, 120_000)
})
