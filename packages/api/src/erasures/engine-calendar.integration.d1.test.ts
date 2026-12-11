import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7, type D1Binding } from '@vibase/storage'
import { runPurge } from '../connections/purge-engine.js'
import { syncCalendarEvent } from '../resources/calendar-events.js'
import { ensureConnection } from '../test/capture-kit.js'
import { AT, MAILBOX_1, MAILBOX_2, type ErasureKit } from '../test/erasure-kit.js'
import {
  MATE,
  OLIVE,
  OWNER,
  PAT,
  PAT_ALT,
  RUN_AT,
  erase,
  interrupting,
  isCommit,
  openEngineKit,
  queueErasure,
  seedForm,
} from '../test/erasure-engine-kit.js'
import { requests } from '../test/erasure-request-kit.js'
import { countsOf } from './preview.js'

// [[CORE982]] group 5 ([[CORE980]] D18, D18a): an erasure takes the person off every meeting, erases whole a meeting that was only between them and the
// team, and leaves no visible event that names them.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

let contact: string
let olive: string
/** identity id by address */
let who: Record<string, string>
beforeEach(async () => {
  await kit.reset()
  await seedForm(kit)
  await ensureConnection(kit.e.binding, kit.e, MAILBOX_1)
  await ensureConnection(kit.e.binding, kit.e, MAILBOX_2)
  contact = await kit.contact('Pat Person')
  olive = await kit.contact('Olive Out')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(PAT_ALT, { contact_id: contact })
  await kit.identity(OLIVE, { contact_id: olive })
  await kit.identity(MATE, { own: true })
  who = Object.fromEntries(
    (await kit.all('select id, value from identities')).map((r) => [r.value as string, r.id as string]),
  )
})

const NAME = (address: string) => `Name of ${address}`
const attendees = (addresses: readonly string[]) =>
  addresses.map((a, i) => ({
    identity_id: who[a]!,
    role: i === 0 ? 'organizer' : 'attendee',
    response: 'accepted',
    name: NAME(a),
  }))
let n = 0
const input = (addresses: readonly string[], over: Record<string, unknown> = {}) => ({
  connection_id: MAILBOX_1,
  external_id: `ext-${++n}`,
  title: 'Intro call',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  all_day: false,
  status: 'confirmed',
  location: null,
  attendees: attendees(addresses),
  ...over,
})
const sync = async (value: ReturnType<typeof input>) =>
  (await kit.e.run(syncCalendarEvent(kit.e.env({ now: new Date(AT), newId: () => uuidv7() }), value))).value.event.id
const meeting = (addresses: readonly string[], over: Record<string, unknown> = {}) => sync(input(addresses, over))

const eventsOf = (id: string) => kit.all('select * from events where resource_id = ? order by seq', id)
const rows = async (id: string) => ({
  event: (await kit.all('select id from calendar_events where id = ?', id)).length,
  attendees: (
    await kit.all(
      'select i.value from calendar_event_attendees a join identities i on i.id = a.identity_id where a.event_id = ? order by i.value',
      id,
    )
  ).map((r) => r.value),
  sources: (await kit.all('select id from calendar_event_sources where event_id = ?', id)).length,
})
const GONE = { event: 0, attendees: [], sources: 0 }

/** Every visible event that still names the person: by an identity id or by the name a provider gave. */
const naming = async (identityIds: readonly string[]) => {
  const needles = [...identityIds, NAME(PAT), NAME(PAT_ALT)]
  const visible = await kit.all(
    "select type, resource_id, coalesce(before, '') || coalesce(after, '') as text from events where resource_type = 'calendar_event' and scrubbed_at is null",
  )
  return visible.filter((x) => needles.some((needle) => (x.text as string).includes(needle)))
}
const theirIds = () => [who[PAT]!, who[PAT_ALT]!]

/** A purge of the second mailbox, which detaches its source from the meetings the first also reports (D17a). */
async function purgeSecondMailbox() {
  await kit.e.update('connections', MAILBOX_2, { deleted_at: AT })
  const [c] = await kit.all('select provider, account_id from connections where id = ?', MAILBOX_2)
  const id = uuidv7()
  await kit.e.insert('connection_purges', {
    id,
    provider: c!.provider,
    account_id: c!.account_id,
    connection_id: MAILBOX_2,
    mailbox: 'second@vibase.test',
    status: 'queued',
    progress: {},
  })
  expect(await runPurge(kit.e.binding as D1Binding, id, { clock: () => new Date(AT) })).toEqual({ phase: 'rows_done' })
}

async function world() {
  // Only between the person and the team, under either address; and one with nobody else at all.
  const whole = await meeting([PAT, OWNER])
  const wholeMate = await meeting([PAT_ALT, MATE])
  const alone = await meeting([PAT])
  // With someone from outside: kept, with every path that emits an event run over it (created, updated, purge's detach).
  const keptUid = 'uid-kept'
  const kept = await meeting([PAT, OLIVE, OWNER], { ical_uid: keptUid, external_id: 'kept-1' })
  await meeting([PAT, OLIVE, OWNER], { ical_uid: keptUid, external_id: 'kept-1', title: 'Moved' })
  await meeting([PAT, OLIVE, OWNER], { ical_uid: keptUid, connection_id: MAILBOX_2, title: 'Moved' })
  // The person was on it and the provider took them off: no attendee row names them, its earlier event does.
  const left = await meeting([OLIVE, PAT], { external_id: 'left-1' })
  await meeting([OLIVE], { external_id: 'left-1' })
  const unrelated = await meeting([OLIVE, OWNER])
  // D5: a note linked only to an erased meeting goes with it; one also about a company stays.
  const note = await kit.note()
  const noteLink = await kit.link(['notes', note], ['calendar_events', whole])
  const company = await kit.company('Acme')
  const noteKept = await kit.note()
  await kit.link(['notes', noteKept], ['calendar_events', whole])
  await kit.link(['notes', noteKept], ['companies', company])
  const keptLink = await kit.link(['companies', company], ['calendar_events', kept])
  await purgeSecondMailbox()
  return { whole, wholeMate, alone, kept, left, unrelated, note, noteLink, noteKept, keptLink }
}

describe('what an erasure does to meetings (D18, D18a)', () => {
  it('erases whole a meeting only between the person and the team, with sources, links and the content of its events', async () => {
    const w = await world()
    await erase(kit, await queueErasure(kit, contact))
    for (const id of [w.whole, w.wholeMate, w.alone]) {
      expect(await rows(id), id).toEqual(GONE)
      for (const e of await eventsOf(id)) expect([e.before, e.after, e.scrubbed_at]).toEqual([null, null, RUN_AT])
    }
    const [link] = await kit.all('select deleted_at from associations where id = ?', w.noteLink)
    expect(link!.deleted_at).toBe(RUN_AT)
    expect((await eventsOf(w.noteLink)).map((e) => e.type)).toEqual(['association.deleted'])
    // D5, as for a thread: the note about nothing else goes, the one also about a company stays.
    expect(await kit.all('select id from notes where id = ?', w.note)).toEqual([])
    expect(await kit.all('select id from notes where id = ?', w.noteKept)).toHaveLength(1)
  })

  it('keeps a meeting with an outsider, less the person, with one calendar_event.updated that has no before', async () => {
    const w = await world()
    const earlier = await eventsOf(w.kept)
    expect(earlier.map((e) => e.type)).toEqual([
      'calendar_event.created',
      'calendar_event.updated',
      'calendar_event.updated',
      'calendar_event.updated',
    ])
    expect(JSON.stringify(earlier)).toContain(NAME(PAT))
    await erase(kit, await queueErasure(kit, contact))

    expect(await rows(w.kept)).toEqual({ event: 1, attendees: [OLIVE, OWNER], sources: 1 })
    const events = await eventsOf(w.kept)
    expect(events).toHaveLength(earlier.length + 1)
    for (const e of events.slice(0, -1)) expect([e.before, e.after, e.scrubbed_at]).toEqual([null, null, RUN_AT])
    const added = events.at(-1)!
    expect([added.type, added.actor_id, added.before, added.scrubbed_at]).toEqual([
      'calendar_event.updated',
      kit.e.user2Id.toLowerCase(),
      null,
      null,
    ])
    const after = JSON.parse(added.after as string)
    expect(after.attendees.map((a: any) => a.identity_id).sort()).toEqual([who[OLIVE], who[OWNER]].sort())
    expect([after.id, after.title, after.updated_at]).toEqual([w.kept, 'Moved', RUN_AT])
    const [link] = await kit.all('select deleted_at from associations where id = ?', w.keptLink)
    expect(link!.deleted_at).toBeNull()
  })

  it('leaves no visible event naming the person, over every path that emitted one', async () => {
    const w = await world()
    const ids = theirIds()
    // Before: the sync's created and updated events, the purge's detach and the meeting the person was taken off all name them.
    const before = new Set((await naming(ids)).map((x) => x.resource_id))
    for (const id of [w.whole, w.wholeMate, w.alone, w.kept, w.left]) expect(before, id).toContain(id)
    await erase(kit, await queueErasure(kit, contact))
    expect(await naming(ids)).toEqual([])
    expect(await kit.all('select * from calendar_event_attendees where identity_id in (?, ?)', ...ids)).toEqual([])
    expect(await kit.all('select * from identities where id in (?, ?)', ...ids)).toEqual([])
    // The one the person had left is still there, with its history emptied and the record as it is now.
    expect(await rows(w.left)).toEqual({ event: 1, attendees: [OLIVE], sources: 1 })
    expect((await eventsOf(w.left)).filter((e) => e.scrubbed_at === null).map((e) => e.type)).toEqual([
      'calendar_event.updated',
    ])
  })

  it('does not touch a meeting that never named the person', async () => {
    const w = await world()
    const was = { rows: await rows(w.unrelated), events: await eventsOf(w.unrelated) }
    await erase(kit, await queueErasure(kit, contact))
    expect({ rows: await rows(w.unrelated), events: await eventsOf(w.unrelated) }).toEqual(was)
  })

  it('takes more meetings than one chunk', async () => {
    const whole: string[] = []
    const kept: string[] = []
    for (let i = 0; i < 7; i++) whole.push(await meeting([PAT, OWNER]))
    for (let i = 0; i < 6; i++) kept.push(await meeting([OLIVE, PAT]))
    const id = await queueErasure(kit, contact)
    expect(await erase(kit, id, { chunkSize: 3, maxChunks: 1 })).toEqual({ phase: 'conversations' })
    expect((await kit.all('select id from calendar_events')).length).toBeGreaterThan(kept.length)
    expect(await erase(kit, id, { chunkSize: 3 })).toEqual({ phase: 'rows_done' })
    for (const m of whole) expect(await rows(m)).toEqual(GONE)
    for (const m of kept) expect(await rows(m)).toEqual({ event: 1, attendees: [OLIVE], sources: 1 })
    expect(await naming(theirIds())).toEqual([])
  })

  it('judges the team as it stood when the erasure was asked for', async () => {
    const m = await meeting([PAT, OLIVE])
    const id = await queueErasure(kit, contact)
    // Marked own after the request: still an outsider, so the meeting is kept.
    await kit.all('update identities set own = 1, contact_id = null, updated_at = ? where id = ?', RUN_AT, who[OLIVE])
    await erase(kit, id)
    expect(await rows(m)).toEqual({ event: 1, attendees: [OLIVE], sources: 1 })
  })
})

describe('the preview of meetings (D18a)', () => {
  it('counts what the engine then does: erased, kept, and the attendee rows taken off the kept ones', async () => {
    const w = await world()
    const classification = await kit.classify(contact)
    const counts = countsOf(classification, kit.definitions)
    expect(counts.erase.calendar_events).toBe(3)
    // The kept meeting, and the one they were taken off.
    expect(counts.keep.calendar_events).toBe(2)
    // One attendee row, on the kept meeting; the meeting they were taken off has none.
    expect(counts.cleared.participants).toBe(1)
    expect(counts.erase.notes).toBe(1)

    const all = async () => (await kit.all('select id from calendar_events')).map((r) => r.id as string)
    const before = await all()
    await erase(kit, await queueErasure(kit, contact))
    const after = new Set(await all())
    expect(before.filter((id) => !after.has(id)).sort()).toEqual([w.whole, w.wholeMate, w.alone].sort())
    expect(after.has(w.kept) && after.has(w.left)).toBe(true)
  })

  it('counts a kept meeting once when it is also linked to the person, and one only linked to them as kept', async () => {
    const attended = await meeting([PAT, OLIVE])
    await kit.link(['contacts', contact], ['calendar_events', attended])
    const linked = await meeting([OLIVE])
    await kit.link(['contacts', contact], ['calendar_events', linked])
    expect(countsOf(await kit.classify(contact), kit.definitions).keep.calendar_events).toBe(2)
  })

  it('is zero-filled when there is no meeting', async () => {
    const counts = countsOf(await kit.classify(contact), kit.definitions)
    expect([counts.erase.calendar_events, counts.keep.calendar_events, counts.cleared.participants]).toEqual([0, 0, 0])
  })

  it('names the team and the outsiders of a meeting', async () => {
    await meeting([PAT, MATE, OLIVE])
    const c = await kit.classify(contact)
    expect(c.team.map((t) => t.value)).toEqual([MATE])
    expect(c.outside.map((o) => o.value)).toEqual([OLIVE])
  })

  it('erasures.create refuses the counts of a preview a meeting has since changed', async () => {
    const { preview, create, asked } = requests(kit)
    const m = input([PAT, OWNER])
    await sync(m)
    const body = await asked(contact)
    expect((await preview(contact)).counts.erase.calendar_events).toBe(1)
    // Someone from outside joins: the meeting is no longer only theirs.
    await sync({ ...m, attendees: attendees([PAT, OWNER, OLIVE]) })
    const refused = await create(body)
    expect([refused.status, refused.body.error.code]).toEqual([409, 'preview_changed'])
    expect(refused.body.error.preview.counts.erase.calendar_events).toBe(0)
    expect(refused.body.error.preview.counts.keep.calendar_events).toBe(1)
    expect((await create(await asked(contact))).status).toBe(202)
  })
})

describe('the commit guards of the calendar chunk', () => {
  const TABLES = [
    'calendar_events',
    'calendar_event_attendees',
    'calendar_event_sources',
    'associations',
    'identities',
    'erasures',
    'purge_staged',
    'events',
  ]
  const dump = async () => {
    const out: Record<string, unknown> = {}
    for (const t of TABLES) out[t] = await kit.all(`select * from "${t}" order by rowid`)
    return out
  }
  /** `drift` lands between the chunk's reads and its commit: the chunk writes nothing. */
  const drifted = async (id: string, drift: () => Promise<unknown>) => {
    let before: Awaited<ReturnType<typeof dump>> | undefined
    const { binding, state } = interrupting(kit, isCommit, async () => {
      await drift()
      before = await dump()
    })
    await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
    expect(state.fired).toBe(true)
    expect(await dump()).toEqual(before)
  }

  it('a sync that adds an outsider to a meeting about to be erased: it is kept, and the rerun is right', async () => {
    const m = input([PAT, OWNER], { external_id: 'drift-1' })
    const meetingId = await sync(m)
    const id = await queueErasure(kit, contact)
    // The person's identity is deleted, so a provider can only report the meeting without them.
    await drifted(id, () => sync({ ...m, attendees: attendees([OWNER, OLIVE]) }))
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    expect(await rows(meetingId)).toEqual({ event: 1, attendees: [OLIVE, OWNER], sources: 1 })
    expect(await naming(theirIds())).toEqual([])
  })

  it('a sync planned before the erasure and committed after it does not bring the person back into an event', async () => {
    const m = input([PAT, OLIVE], { external_id: 'drift-2' })
    const meetingId = await sync(m)
    const id = await queueErasure(kit, contact)
    kit.e.betweenPlanAndCommit(async () => {
      await erase(kit, id)
    })
    await expect(sync({ ...m, attendees: attendees([OLIVE]), title: 'Changed' })).rejects.toBeInstanceOf(UnitDriftError)
    expect(await naming(theirIds())).toEqual([])
    expect(await rows(meetingId)).toEqual({ event: 1, attendees: [OLIVE], sources: 1 })
  })

  // Each guard alone: a write that touches only what it watches.
  it.each<[string, (meetingId: string, erasureId: string) => Promise<unknown>]>([
    [
      'an attendee appears',
      (meetingId) =>
        kit.all(
          "insert into calendar_event_attendees (id, event_id, identity_id, role, response, name, created_by, created_at) values (?, ?, ?, 'attendee', 'accepted', null, ?, ?)",
          uuidv7(),
          meetingId,
          who[OLIVE],
          kit.e.userId,
          AT,
        ),
    ],
    [
      'a teammate stops being own',
      () => kit.all('update identities set own = 0, updated_at = ? where id = ?', RUN_AT, who[MATE]),
    ],
    [
      'a source appears',
      (meetingId) =>
        kit.all(
          "insert into calendar_event_sources (id, event_id, connection_id, external_id, created_by, created_at) values (?, ?, ?, 'raw', ?, ?)",
          uuidv7(),
          meetingId,
          MAILBOX_2,
          kit.e.userId,
          AT,
        ),
    ],
    ['a link appears', async (meetingId) => kit.link(['notes', await kit.note()], ['calendar_events', meetingId])],
    [
      'an event of the meeting appears',
      (meetingId) =>
        kit.all(
          "insert into events (id, type, resource_type, resource_id, actor_id, created_at, before, after) values (?, 'calendar_event.updated', 'calendar_event', ?, ?, ?, null, null)",
          uuidv7(),
          meetingId,
          kit.e.userId,
          AT,
        ),
    ],
    [
      'the progress changes',
      (_meetingId, erasureId) =>
        kit.all('update erasures set progress = ? where id = ?', '{"messages_removed":0}', erasureId),
    ],
  ])('%s: UnitDriftError, nothing written, and the rerun finishes', async (_name, drift) => {
    const meetingId = await meeting([PAT, MATE])
    // In the same chunk: Olive is already among the attendees read, so one joining the first meeting changes no identity the chunk watches.
    await meeting([PAT, OLIVE])
    const id = await queueErasure(kit, contact)
    await drifted(id, () => drift(meetingId, id))
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    expect(await naming(theirIds())).toEqual([])
    expect(await kit.all('select * from calendar_event_attendees where identity_id in (?, ?)', ...theirIds())).toEqual(
      [],
    )
  })
})
