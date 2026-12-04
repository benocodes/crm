import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE841]] (spec [[CORE135]] D1, D1a, D7, D9, D16): what the database itself refuses once `0002` is applied. Raw SQL is the permitted
// exception: no operation writes a logged row yet, and the guards are the backstop under the ones that will.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-04T09:00:00.000Z'
const LATER = '2026-12-04T10:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const IDENTITY = id(1)
const IDENTITY_2 = id(2)
const THREAD = id(3)
const MESSAGE = id(4)
const CAPTURED = id(5)
const LOGGED = id(6)
const CAPTURED_PARTICIPANT = id(7)
const LOGGED_PARTICIPANT = id(8)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['LOGGED'])
  d1 = local.bindings.LOGGED!
})
afterAll(() => local.dispose())

const attempt = (text: string, ...binds: unknown[]) =>
  d1
    .batch([d1.prepare(text).bind(...binds)])
    .then(() => null)
    .catch((e: Error) => e.message)
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return attempt(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
}
const one = async (text: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? [])[0] as Record<string, unknown> | undefined

let seq = 100
/** A logged call with no thread or message. */
const logged = (over: Record<string, unknown> = {}) => ({
  id: id(seq++),
  kind: 'call',
  channel: 'phone',
  direction: 'outbound',
  occurred_at: AT,
  created_by: USER,
  created_at: AT,
  updated_at: AT,
  origin: 'logged',
  ...over,
})
const captured = (over: Record<string, unknown> = {}) => logged({ origin: 'captured', ...over })

beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  for (const [identity, value] of [
    [IDENTITY, 'a@x.test'],
    [IDENTITY_2, 'b@x.test'],
  ])
    expect(
      await insert('identities', {
        id: identity,
        kind: 'email',
        value,
        created_by: USER,
        created_at: AT,
        updated_at: AT,
      }),
    ).toBeNull()
  expect(await insert('threads', { id: THREAD, channel: 'email', created_by: USER, created_at: AT })).toBeNull()
  expect(
    await insert('messages', {
      id: MESSAGE,
      thread_id: THREAD,
      channel: 'email',
      kind: 'message',
      external_id: 'm@x.test',
      occurred_at: AT,
      preview: 'p',
      content_key: 'k',
      version: 1,
      created_by: USER,
      created_at: AT,
    }),
  ).toBeNull()
  expect(
    await insert(
      'interactions',
      captured({ id: CAPTURED, kind: 'message', channel: 'email', thread_id: THREAD, message_id: MESSAGE }),
    ),
  ).toBeNull()
  expect(await insert('interactions', logged({ id: LOGGED }))).toBeNull()
  for (const [participant, interaction] of [
    [CAPTURED_PARTICIPANT, CAPTURED],
    [LOGGED_PARTICIPANT, LOGGED],
  ])
    expect(
      await insert('interaction_participants', {
        id: participant,
        interaction_id: interaction,
        identity_id: IDENTITY,
        role: 'from',
        created_by: USER,
        created_at: AT,
      }),
    ).toBeNull()
})

describe('captured rows are fixed (D9: triggers)', () => {
  it('an UPDATE of a captured row is refused', async () => {
    for (const set of [`summary = 'x'`, `occurred_at = '${LATER}'`, `updated_at = '${LATER}'`])
      expect(await attempt(`UPDATE interactions SET ${set} WHERE id = ?`, CAPTURED), set).toMatch(/append_only/)
  })

  it('an UPDATE of a logged row is accepted, soft delete included', async () => {
    expect(
      await attempt(
        `UPDATE interactions SET summary = 'x', occurred_at = ?, updated_at = ? WHERE id = ?`,
        LATER,
        LATER,
        LOGGED,
      ),
    ).toBeNull()
    expect(await attempt('UPDATE interactions SET deleted_at = ? WHERE id = ?', LATER, LOGGED)).toBeNull()
  })

  it('origin never changes, in either direction', async () => {
    expect(await attempt(`UPDATE interactions SET origin = 'logged' WHERE id = ?`, CAPTURED)).toMatch(/append_only/)
    expect(await attempt(`UPDATE interactions SET origin = 'captured' WHERE id = ?`, LOGGED)).toMatch(/append_only/)
  })

  it('every DELETE of an interaction is refused, captured or logged', async () => {
    const bare = logged()
    expect(await insert('interactions', bare)).toBeNull()
    const bareCaptured = captured()
    expect(await insert('interactions', bareCaptured)).toBeNull()
    for (const target of [bare.id, bareCaptured.id])
      expect(await attempt('DELETE FROM interactions WHERE id = ?', target)).toMatch(/append_only/)
  })

  it("a captured row's participant cannot be deleted; a logged row's can", async () => {
    expect(await attempt('DELETE FROM interaction_participants WHERE id = ?', CAPTURED_PARTICIPANT)).toMatch(
      /append_only/,
    )
    expect(await attempt('DELETE FROM interaction_participants WHERE id = ?', LOGGED_PARTICIPANT)).toBeNull()
  })

  it('no participant is ever updated', async () => {
    for (const target of [CAPTURED_PARTICIPANT, LOGGED_PARTICIPANT])
      expect(
        await attempt('UPDATE interaction_participants SET identity_id = ? WHERE id = ?', IDENTITY_2, target),
      ).toMatch(/append_only/)
  })
})

describe('the row CHECKs (D1, D1a)', () => {
  it('a logged row points at no thread and no message, and has no message kind', async () => {
    const pointers = { thread_id: THREAD, message_id: MESSAGE }
    for (const over of [
      { thread_id: THREAD },
      { message_id: MESSAGE },
      // with both pointers set `interactions_kind_pointers` is satisfied, so only the logged rule can refuse these
      { kind: 'message', ...pointers },
      { kind: 'reaction', ...pointers },
    ])
      expect(await insert('interactions', logged(over)), JSON.stringify(over)).toMatch(
        /interactions_logged_points_nowhere/,
      )
  })

  it('a captured row may point at a thread', async () => {
    expect(await insert('interactions', captured({ thread_id: THREAD }))).toBeNull()
  })

  it('only a logged row may carry deleted_at', async () => {
    expect(await insert('interactions', captured({ deleted_at: LATER }))).toMatch(/interactions_captured_not_deleted/)
    expect(await insert('interactions', logged({ deleted_at: LATER }))).toBeNull()
  })

  it('origin is closed, and defaults to captured with the constant updated_at that every writer overrides', async () => {
    expect(await insert('interactions', logged({ origin: 'imported' }))).toMatch(/interactions_origin/)
    const row = {
      id: id(seq++),
      kind: 'call',
      channel: 'phone',
      direction: 'inbound',
      occurred_at: AT,
      created_by: USER,
      created_at: AT,
    }
    expect(await insert('interactions', row)).toBeNull()
    expect(
      await one('SELECT origin, summary, external_ref, updated_at, deleted_at FROM interactions WHERE id = ?', row.id),
    ).toEqual({
      origin: 'captured',
      summary: null,
      external_ref: null,
      updated_at: '1970-01-01T00:00:00.000Z',
      deleted_at: null,
    })
  })

  it('summary is 1 to 2000 characters and external_ref 1 to 500, or null', async () => {
    expect(
      await insert('interactions', logged({ summary: 'x'.repeat(2000), external_ref: 'r'.repeat(500) })),
    ).toBeNull()
    for (const [column, value] of [
      ['summary', ''],
      ['summary', 'x'.repeat(2001)],
      ['external_ref', ''],
      ['external_ref', 'r'.repeat(501)],
    ] as const)
      expect(await insert('interactions', logged({ [column]: value })), `${column} ${value.length}`).toMatch(
        new RegExp(`interactions_${column}_length`),
      )
  })

  it('updated_at and deleted_at are timestamps', async () => {
    expect(await insert('interactions', logged({ updated_at: '2026-12-04' }))).toMatch(
      /interactions_updated_at_timestamp/,
    )
    expect(await insert('interactions', logged({ deleted_at: '2026-12-04' }))).toMatch(
      /interactions_deleted_at_timestamp/,
    )
  })
})

describe('external_ref is unique per channel among live rows (D7: partial index)', () => {
  const ref = (over: Record<string, unknown> = {}) => logged({ external_ref: 'ref-1', ...over })
  const REFUSED = /UNIQUE constraint failed: interactions\.channel, interactions\.external_ref/

  it('refuses a second live row with the same channel and ref', async () => {
    expect(await insert('interactions', ref())).toBeNull()
    expect(await insert('interactions', ref())).toMatch(REFUSED)
  })

  it('the same ref on another channel is another pair', async () => {
    expect(await insert('interactions', ref())).toBeNull()
    expect(await insert('interactions', ref({ channel: 'video' }))).toBeNull()
  })

  it('a soft-deleted row frees its pair', async () => {
    const first = ref()
    expect(await insert('interactions', first)).toBeNull()
    expect(await attempt('UPDATE interactions SET deleted_at = ? WHERE id = ?', LATER, first.id)).toBeNull()
    expect(await insert('interactions', ref())).toBeNull()
    expect(await insert('interactions', ref({ deleted_at: LATER }))).toBeNull()
  })

  it('null refs never collide', async () => {
    expect(await insert('interactions', logged())).toBeNull()
    expect(await insert('interactions', logged())).toBeNull()
  })
})

describe('association relations are a vocabulary (D16: foreign key)', () => {
  const edge = (over: Record<string, unknown> = {}) => ({
    id: id(seq++),
    a_type: 'contacts',
    a_id: id(900),
    b_type: 'tasks',
    b_id: id(901),
    created_by: USER,
    created_at: AT,
    updated_at: AT,
    ...over,
  })

  it('refuses an unknown relation', async () => {
    expect(await insert('associations', edge({ relation: 'champion' }))).toMatch(/FOREIGN KEY constraint failed/)
  })

  it('accepts related_to, given or defaulted', async () => {
    expect(await insert('associations', edge({ relation: 'related_to' }))).toBeNull()
    expect(await insert('associations', edge({ b_id: id(902) }))).toBeNull()
  })
})
