import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { AT, type ErasureKit } from '../test/erasure-kit.js'
import {
  QUEUED_AT,
  RUN_AT,
  dumpAll,
  erase,
  interrupting,
  isChunkRead,
  isCommit,
  openEngineKit,
  queueErasure,
  seedForm,
  MATE,
  OLIVE,
  OWNER,
  PAT,
} from '../test/erasure-engine-kit.js'

// [[CORE878]] group 4 ([[CORE875]] D16): each guard, with a write that lands between a chunk's reads and its commit. The chunk writes nothing and the
// next run judges again.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

let identity: Record<string, string>
let contact: string
beforeEach(async () => {
  await kit.reset()
  await seedForm(kit)
  contact = await kit.contact('Pat Person')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(MATE, { own: true })
  await kit.identity(OLIVE)
  identity = Object.fromEntries(
    (await kit.all('select id, value from identities')).map((r) => [r.value as string, r.id as string]),
  )
})

/** An append-only trigger dropped for one write: the guard is about any change of a row, not about how one could be made. */
async function bypassing(trigger: string, table: string, write: () => Promise<unknown>) {
  const [{ sql }] = (await kit.all('select sql from sqlite_master where name = ?', trigger)) as [{ sql: string }]
  await kit.all(`drop trigger ${trigger}`)
  await write()
  await kit.all(sql)
  expect(await kit.all('select 1 from sqlite_master where name = ? and tbl_name = ?', trigger, table)).toHaveLength(1)
}

const participant = (interactionId: string, identityId: string, role = 'cc') =>
  kit.all(
    'insert into interaction_participants (id, interaction_id, identity_id, role, created_by, created_at) values (?, ?, ?, ?, ?, ?)',
    uuidv7(),
    interactionId,
    identityId,
    role,
    kit.e.userId,
    AT,
  )

const newEvent = (type: string, resourceId: string) =>
  kit.all(
    'insert into events (id, created_at, type, resource_type, resource_id, actor_id, "before", "after") values (?, ?, ?, ?, ?, ?, null, ?)',
    uuidv7(),
    AT,
    `${type}.updated`,
    type,
    resourceId,
    kit.e.userId,
    '{}',
  )

/** A message that arrives in the thread of `like`, with no interaction yet. */
const newMessage = (like: string) =>
  kit.all(
    `insert into messages (id, thread_id, channel, kind, external_id, occurred_at, preview, content_key, version, created_by, created_at)
     select ?, thread_id, channel, kind, ?, occurred_at, preview, content_key, 1, created_by, created_at from messages where id = ?`,
    uuidv7(),
    `${uuidv7()}@erase.test`,
    like,
  )

/** The chunk fails on drift and nothing of it is written: the database is what the interfering write left. */
async function refused(id: string, interfere: () => Promise<unknown>, when = isCommit) {
  let left!: Awaited<ReturnType<typeof dumpAll>>
  const { binding, state } = interrupting(kit, when, async () => {
    await interfere()
    left = await dumpAll(kit)
  })
  await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
  expect(state.fired).toBe(true)
  expect(await dumpAll(kit)).toEqual(left)
}

const threadLeft = async (threadId: string) => (await kit.all('select id from threads where id = ?', threadId)).length

describe('chunk (1): a conversation is removed only as it was read', () => {
  const setup = async () => {
    const first = await kit.mail([PAT, OWNER], { attachments: 1 })
    const second = await kit.mail([MATE, PAT], { reply: first })
    const request = await kit.request({ thread_id: first.threadId })
    return { first, second, request, id: await queueErasure(kit, contact) }
  }
  type Setup = Awaited<ReturnType<typeof setup>>

  /** [what changed, the write, whether the thread is still the person's alone afterwards] */
  const cases: [string, (s: Setup) => Promise<unknown>, boolean][] = [
    ['a new outside participant', (s) => participant(s.second.interactionId, identity[OLIVE]!), false],
    [
      'a participant row re-pointed at an outsider',
      (s) =>
        bypassing('interaction_participants_append_only', 'interaction_participants', () =>
          kit.all(
            'update interaction_participants set identity_id = ? where interaction_id = ? and identity_id = ?',
            identity[OLIVE]!,
            s.second.interactionId,
            identity[MATE]!,
          ),
        ),
      false,
    ],
    ['another row of someone already taking part', (s) => participant(s.second.interactionId, identity[OWNER]!), true],
    [
      'a column of a participant row',
      (s) =>
        bypassing('interaction_participants_append_only', 'interaction_participants', () =>
          kit.all(
            "update interaction_participants set name = 'Renamed' where interaction_id = ?",
            s.second.interactionId,
          ),
        ),
      true,
    ],
    [
      'a column of an interaction',
      (s) =>
        bypassing('interactions_append_only', 'interactions', () =>
          kit.all("update interactions set direction = 'outbound' where id = ?", s.first.interactionId),
        ),
      true,
    ],
    [
      "a participant identity's own",
      () => kit.all('update identities set own = 0 where id = ?', identity[MATE]!),
      false,
    ],
    [
      'a participant identity written again, its own and contact as they were',
      () => kit.all('update identities set updated_at = ? where id = ?', RUN_AT, identity[MATE]!),
      false,
    ],
    [
      "a participant identity's contact",
      async () => {
        const other = await kit.contact('Other')
        await kit.all('update identities set contact_id = ? where id = ?', other, identity[PAT]!)
      },
      true,
    ],
    ['a new message in the thread', (s) => newMessage(s.first.messageId), true],
    ['a new event of a message', (s) => newEvent('message', s.first.messageId), true],
    ['a new event of the thread', (s) => newEvent('thread', s.first.threadId), true],
    [
      'a request it detaches',
      (s) => kit.all("update action_requests set reason = 'changed' where id = ?", s.request),
      true,
    ],
  ]

  it.each(cases)('%s: nothing is written, and the next run judges again', async (_name, change, stillOnly) => {
    const s = await setup()
    await refused(s.id, () => change(s))
    await erase(kit, s.id)
    expect(await threadLeft(s.first.threadId)).toBe(stillOnly ? 0 : 1)
  })

  it('a thread that gained an outsider between its selection and its reading is kept', async () => {
    const s = await setup()
    const { binding, state } = interrupting(kit, isChunkRead, () =>
      participant(s.second.interactionId, identity[OLIVE]!),
    )
    expect(await erase(kit, s.id, {}, binding)).toEqual({ phase: 'rows_done' })
    expect(state.fired).toBe(true)
    expect(await threadLeft(s.first.threadId)).toBe(1)
    expect(await kit.all('select id from messages where thread_id = ?', s.first.threadId)).toHaveLength(2)
    expect((await kit.all('select thread_id from action_requests where id = ?', s.request))[0]!.thread_id).toBe(
      s.first.threadId,
    )
  })

  it('a marked message: a message added to its thread between read and commit refuses the unit', async () => {
    const only = await kit.mail([OLIVE, PAT])
    const id = await queueErasure(kit, contact, { erased_from_review: [{ type: 'messages', id: only.messageId }] })
    await refused(id, () => newMessage(only.messageId))
    await erase(kit, id)
    // The marked message is gone and the thread, no longer emptied, stays.
    expect(await kit.all('select id from messages where id = ?', only.messageId)).toEqual([])
    expect(await threadLeft(only.threadId)).toBe(1)
  })
})

describe('chunk (3): a kept interaction loses the person only as it was read', () => {
  const setup = async () => {
    const logged = await kit.logged([identity[PAT]!, identity[OLIVE]!])
    return { logged, id: await queueErasure(kit, contact) }
  }
  const pats = async (interactionId: string) =>
    (
      await kit.all(
        'select id from interaction_participants where interaction_id = ? and identity_id = ?',
        interactionId,
        identity[PAT]!,
      )
    ).length

  it.each<[string, (logged: string) => Promise<unknown>]>([
    ['a new participant row', (logged) => participant(logged, identity[MATE]!)],
    [
      'a participant row re-pointed',
      (logged) =>
        bypassing('interaction_participants_append_only', 'interaction_participants', () =>
          kit.all(
            'update interaction_participants set identity_id = ? where interaction_id = ? and identity_id = ?',
            identity[MATE]!,
            logged,
            identity[OLIVE]!,
          ),
        ),
    ],
    ['a new event of the interaction', (logged) => newEvent('interaction', logged)],
  ])('%s: nothing is written, and the next run does it', async (_name, change) => {
    const s = await setup()
    await refused(s.id, () => change(s.logged))
    await erase(kit, s.id)
    // Re-pointed at the team, the interaction is only theirs: chunk (2) removes it.
    expect(await pats(s.logged)).toBe(0)
    expect(await kit.all('select id from interactions where id = ?', s.logged)).toHaveLength(
      _name === 'a participant row re-pointed' ? 0 : 1,
    )
    const live = await kit.all('select type from events where resource_id = ? and scrubbed_at is null', s.logged)
    expect(live.map((r) => r.type)).toEqual(_name === 'a participant row re-pointed' ? [] : ['interaction.updated'])
  })
})

// 878.16: the team is the team as it stood when the erasure was asked for. An identity written since counts as outside, own or not.
describe('the team as of the request', () => {
  /** A thread and a logged interaction between Pat and Olive, then the erasure asked for. */
  const setup = async () => {
    const mail = await kit.mail([PAT, OLIVE])
    const logged = await kit.logged([identity[PAT]!, identity[OLIVE]!])
    return { mail, logged, id: await queueErasure(kit, contact) }
  }
  const markOwn = (at: string) =>
    kit.all('update identities set own = 1, updated_at = ? where id = ?', at, identity[OLIVE]!)
  const naming = async (interactionId: string) =>
    (
      await kit.all(
        'select i.value from interaction_participants p join identities i on i.id = p.identity_id where p.interaction_id = ? order by 1',
        interactionId,
      )
    ).map((r) => r.value)

  it.each([
    ['after the request', RUN_AT],
    ['at the instant of the request', QUEUED_AT],
  ])('an outside identity marked own %s: the thread is kept and the person leaves it', async (_name, at) => {
    const s = await setup()
    await markOwn(at)
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
    expect(await threadLeft(s.mail.threadId)).toBe(1)
    expect(await naming(s.mail.interactionId)).toEqual([OLIVE])
    // The logged one too is with others: chunk (3) takes the person out of it.
    expect(await naming(s.logged)).toEqual([OLIVE])
    const updated = await kit.all("select resource_id from events where type = 'interaction.updated' order by 1")
    expect(updated.map((r) => r.resource_id)).toEqual([s.mail.interactionId, s.logged].sort())
  })

  it('an identity marked own before the request is the team: the thread and the logged interaction go', async () => {
    await markOwn(AT)
    const s = await setup()
    await erase(kit, s.id)
    expect(await threadLeft(s.mail.threadId)).toBe(0)
    expect(await kit.all('select id from interactions where id = ?', s.logged)).toEqual([])
  })
})
