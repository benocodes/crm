import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import type { ObjectDeclaration } from '../custom/declaration.js'
import { LINK } from '../test/engines.js'
import { AT, EXTEND, OBJECTS, openErasureKit, sorted, type EarlierFile, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE876]] group 6 (876.2, 876.6): bounded on D1 and read-only. The schema has enough custom objects that one nested compound SELECT is needed (D1 allows 5 terms each).
const MANY: Record<string, ObjectDeclaration> = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [
    `thing_${i}__c`,
    {
      fields: {
        signer: { kind: 'reference', target: 'contacts', ...(i % 2 === 0 ? { required: true } : {}) },
        label: { kind: 'text' },
      },
    } satisfies ObjectDeclaration,
  ]),
)
/** [[CORE882]] D28 (b): a required chain as long as the data, so a read per level would show in the statement count. */
const CHAIN: Record<string, ObjectDeclaration> = {
  chain__c: {
    fields: {
      signer: { kind: 'reference', target: 'contacts', required: true },
      previous: { kind: 'reference', target: 'chain__c', required: true },
    },
  },
}
/** The widest object a schema may declare: 90 references, so a row's references span all three arrays and the OR chain is at its longest. */
const WIDE: Record<string, ObjectDeclaration> = {
  wide__c: {
    fields: Object.fromEntries(
      Array.from({ length: 90 }, (_, i) => [
        `ref_${i}`,
        { kind: 'reference', target: i % 2 === 0 ? 'contacts' : 'companies' } as const,
      ]),
    ),
  },
}
/** [[CORE882]]: what an earlier schema file also had, now archived: a table, a column on a built-in, and a reference beside the widest object's 90. */
const EARLIER = {
  objects: {
    ...OBJECTS,
    ...MANY,
    ...CHAIN,
    wide__c: { fields: { old_ref: { kind: 'reference', target: 'companies' } } },
    old__c: {
      fields: {
        who: { kind: 'reference', target: 'contacts' },
        task: { kind: 'reference', target: 'tasks' },
      },
    },
  } satisfies Record<string, ObjectDeclaration>,
  extend: { ...EXTEND, tasks: { ...EXTEND.tasks, old_contact__c: { kind: 'reference', target: 'contacts' } } },
} satisfies EarlierFile
const THREADS = 600
const IDENTITIES = 150

let kit: ErasureKit
beforeAll(async () => {
  kit = await openErasureKit({ ...OBJECTS, ...MANY, ...CHAIN, ...WIDE }, EXTEND, EARLIER)
}, 60_000)
afterAll(() => kit.close())

/** The binding, counting each statement it sends and the most parameters any of them binds. */
function counting() {
  const seen = { statements: 0, parameters: 0 }
  const real = kit.e.d1!
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          seen.parameters = Math.max(seen.parameters, values.length)
          return p.bind(...values)
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    batch: (statements: D1PreparedLike[]) => {
      seen.statements += statements.length
      return real.batch(statements)
    },
  }
  const binding = d1Binding(d1, {
    organizationId: kit.e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  }) as D1Binding
  return { binding, seen }
}

/** Inserts `rows` with one statement per 500, however many columns. */
async function bulk(table: string, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 500) {
    const slice = rows.slice(i, i + 500)
    const cols = Object.keys(slice[0]!)
    await kit.all(
      `insert into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) select ${cols
        .map((c) => `json_extract(value, '$.${c}')`)
        .join(', ')} from json_each(?)`,
      JSON.stringify(slice),
    )
  }
}

/** A person with `threads` threads only with the owner, `identities` identities spread over merged contacts, and one of everything per thread. */
async function seed(threads: number, identities: number) {
  const { own } = await kit.reset()
  const by = { created_by: kit.e.userId, created_at: AT }
  const stamped = { ...by, updated_at: AT }
  const person = await kit.contact('Ann')
  const tombstones = Array.from({ length: identities - 1 }, () => uuidv7())
  if (tombstones.length > 0)
    await bulk(
      'contacts',
      tombstones.map((id) => ({ id, name: 'Old', deleted_at: AT, merged_into_id: person, ...stamped })),
    )
  const ids = Array.from({ length: identities }, () => uuidv7())
  await bulk(
    'identities',
    ids.map((id, i) => ({
      id,
      kind: 'email',
      value: `p${i}@person.test`,
      contact_id: i === 0 ? person : tombstones[i - 1],
      own: 0,
      ...stamped,
    })),
  )
  const rows = Array.from({ length: threads }, () => ({
    thread: uuidv7(),
    message: uuidv7(),
    interaction: uuidv7(),
    logged: uuidv7(),
    note: uuidv7(),
    task: uuidv7(),
    project: uuidv7(),
    contract: uuidv7(),
  }))
  await bulk(
    'threads',
    rows.map((r) => ({ id: r.thread, channel: 'email', subject: 'S', ...by })),
  )
  await bulk(
    'messages',
    rows.map((r, i) => ({
      id: r.message,
      thread_id: r.thread,
      channel: 'email',
      kind: 'message',
      external_id: `x${i}@bulk.test`,
      occurred_at: AT,
      preview: 'p',
      content_key: `orgs/x/${i}`,
      version: 1,
      ...by,
    })),
  )
  await bulk(
    'interactions',
    rows.flatMap((r) => [
      {
        id: r.interaction,
        kind: 'message',
        channel: 'email',
        thread_id: r.thread,
        message_id: r.message,
        direction: 'inbound',
        origin: 'captured',
        summary: null,
        occurred_at: AT,
        ...stamped,
      },
      {
        id: r.logged,
        kind: 'meeting',
        channel: 'in_person',
        thread_id: null,
        message_id: null,
        direction: 'inbound',
        origin: 'logged',
        summary: 'Lunch',
        occurred_at: AT,
        ...stamped,
      },
    ]),
  )
  await bulk(
    'interaction_participants',
    rows.flatMap((r, i) => {
      const identity = ids[i % identities]!
      return [r.interaction, r.logged].flatMap((interaction_id) => [
        { id: uuidv7(), interaction_id, identity_id: identity, role: 'from', ...by },
        { id: uuidv7(), interaction_id, identity_id: own, role: 'to', ...by },
      ])
    }),
  )
  await bulk(
    'notes',
    rows.map((r) => ({ id: r.note, content: 'n', ...stamped })),
  )
  await bulk(
    'tasks',
    rows.map((r) => ({ id: r.task, title: 't', contact__c: person, old_contact__c: person, ...stamped })),
  )
  // The archived table names the person on every row and every second task, which is then kept.
  await bulk(
    'old__c',
    rows.map((r, i) => ({ id: uuidv7(), who: person, task: i % 2 === 0 ? r.task : null, ...stamped })),
  )
  await bulk(
    'thing_0__c',
    rows.map((r) => ({ id: r.contract, signer: person, ...stamped })),
  )
  // One chain, `threads` long: the first signs the person, each later one requires the one before it.
  const bystander = await kit.contact('Bob')
  const chain = rows.map(() => uuidv7())
  await bulk(
    'chain__c',
    chain.map((id, i) => ({
      id,
      signer: i === 0 ? person : bystander,
      previous: chain[i === 0 ? 0 : i - 1],
      ...stamped,
    })),
  )
  await bulk(
    'thing_29__c',
    rows.map((r) => ({ id: r.project, signer: person, ...stamped })),
  )
  await bulk(
    'associations',
    rows.map((r) => ({
      id: uuidv7(),
      a_type: 'notes',
      a_id: r.note,
      b_type: 'threads',
      b_id: r.thread,
      relation: 'related_to',
      ...stamped,
    })),
  )
  // [[CORE884]]: a review list as long as the data: a thread and a logged interaction with others, and a tag and a custom record linked to the person.
  const outsider = await kit.identity('bob@other.test')
  const withOthers = Array.from({ length: threads }, () => ({
    thread: uuidv7(),
    message: uuidv7(),
    interaction: uuidv7(),
    logged: uuidv7(),
    tag: uuidv7(),
    project: uuidv7(),
  }))
  await bulk(
    'threads',
    withOthers.map((r) => ({ id: r.thread, channel: 'email', subject: 'Shared', ...by })),
  )
  await bulk(
    'messages',
    withOthers.map((r, i) => ({
      id: r.message,
      thread_id: r.thread,
      channel: 'email',
      kind: 'message',
      external_id: `y${i}@bulk.test`,
      occurred_at: AT,
      preview: 'p',
      content_key: `orgs/y/${i}`,
      version: 1,
      ...by,
    })),
  )
  const captured = {
    kind: 'message',
    channel: 'email',
    direction: 'inbound',
    origin: 'captured',
    summary: null,
    occurred_at: AT,
    ...stamped,
  }
  await bulk(
    'interactions',
    withOthers.map((r) => ({ id: r.interaction, thread_id: r.thread, message_id: r.message, ...captured })),
  )
  await bulk(
    'interactions',
    withOthers.map((r) => ({
      id: r.logged,
      ...captured,
      kind: 'meeting',
      origin: 'logged',
      thread_id: null,
      message_id: null,
      summary: 'Coffee',
    })),
  )
  await bulk(
    'interaction_participants',
    withOthers.flatMap((r) =>
      [r.interaction, r.logged].flatMap((interaction_id) => [
        { id: uuidv7(), interaction_id, identity_id: ids[0], role: 'from', ...by },
        { id: uuidv7(), interaction_id, identity_id: outsider, role: 'to', ...by },
      ]),
    ),
  )
  await bulk(
    'tags',
    withOthers.map((r, i) => ({ id: r.tag, name: `tag ${i}`, ...stamped })),
  )
  await bulk(
    'thing_1__c',
    withOthers.map((r) => ({ id: r.project, signer: bystander, label: 'Kept', ...stamped })),
  )
  await bulk(
    'associations',
    withOthers.flatMap((r) => [
      {
        id: uuidv7(),
        a_type: 'contacts',
        a_id: person,
        b_type: 'tags',
        b_id: r.tag,
        relation: 'related_to',
        ...stamped,
      },
      {
        id: uuidv7(),
        a_type: 'contacts',
        a_id: person,
        b_type: 'thing_1__c',
        b_id: r.project,
        relation: 'related_to',
        ...stamped,
      },
    ]),
  )
  return { person, rows }
}

/** Every table's row count, and the event log whole. */
async function snapshot() {
  const tables = (
    await kit.all("select name from sqlite_master where type = 'table' and name not glob '_cf*' order by name")
  ).map((r) => r.name as string)
  expect(tables).toContain('erasures')
  const counts: Record<string, number> = {}
  for (const t of tables) counts[t] = (await kit.all(`select count(*) as n from "${t}"`))[0]!.n as number
  return { counts, events: await kit.all('select * from events order by seq') }
}

describe('bounded on D1', () => {
  it(`sends as many statements for ${THREADS} threads and ${IDENTITIES} identities as for one thread, none binding over 100 parameters`, async () => {
    const small = await seed(1, 1)
    const first = counting()
    const one = await kit.classify(small.person, first.binding)
    expect(one.unless_kept.threads).toHaveLength(1)
    expect(new Set(one.review.map((r) => r.type))).toEqual(
      new Set(['messages', 'interactions', 'tags', 'thing_1__c', 'tasks']),
    )

    const large = await seed(THREADS, IDENTITIES)
    const second = counting()
    const c = await kit.classify(large.person, second.binding)

    expect(first.seen.statements).toBeGreaterThan(0)
    expect(second.seen.statements).toBe(first.seen.statements)
    expect(second.seen.parameters).toBeLessThanOrEqual(100)
    expect(c.person.contacts).toHaveLength(IDENTITIES)
    expect(c.person.identities).toHaveLength(IDENTITIES)
    expect(c.always.contacts).toHaveLength(IDENTITIES)
    expect(c.always.identities).toHaveLength(IDENTITIES)
    // The person's rows in each conversation of their own and in each one with others.
    expect(c.always.participants).toHaveLength(THREADS * 4)
    expect(sorted(c.unless_kept.threads)).toEqual(sorted(large.rows.map((r) => r.thread)))
    expect(sorted(c.unless_kept.interactions)).toEqual(sorted(large.rows.map((r) => r.logged)))
    expect(sorted(c.unless_kept.notes)).toEqual(sorted(large.rows.map((r) => r.note)))
    expect(sorted(c.unless_kept.tasks)).toEqual(sorted(large.rows.filter((_, i) => i % 2 === 1).map((r) => r.task)))
    expect(c.blockers.archived_references).toEqual([
      { object: 'old__c', field: 'who', count: THREADS },
      { object: 'tasks', field: 'old_contact__c', count: THREADS },
    ])
    // Every task and every custom record that requires nothing and names the person: its nullable reference is to be set to null.
    expect(c.references_to_null).toHaveLength(THREADS * 2)
    expect(c.always.custom_records.filter((r) => r.type === 'thing_0__c')).toHaveLength(THREADS)
    expect(c.always.custom_records.filter((r) => r.type === 'chain__c')).toHaveLength(THREADS)
    expect(c.always.custom_records).toHaveLength(THREADS * 2)
    expect(c.unless_kept.custom_records.map((r) => r.id).sort()).toEqual(sorted(large.rows.map((r) => r.project)))
    expect(c.kept_counts).toEqual({ threads: THREADS, interactions: THREADS, action_requests: 0, action_executions: 0 })
    expect(c.team).toHaveLength(1)
    expect(c.outside).toHaveLength(1)
    // Every review item, each with its title: the messages and logged interactions with others, the tags and the custom records linked to the person, and the kept tasks
    // (every second one), whose reference to the person is to be set to null.
    expect(c.review).toHaveLength(THREADS * 4 + THREADS / 2)
    expect(new Set(c.review.map((r) => `${r.type}:${r.title?.replace(/ \d+$/, '')}:${r.erasable}`))).toEqual(
      new Set([
        'messages:Shared:true',
        'interactions:Coffee:true',
        'tags:tag:false',
        'thing_1__c:Kept:true',
        // The archived table's rows name each kept task, so none is erasable (884.19).
        'tasks:t:false',
      ]),
    )
    expect(Object.keys(c.titles).length).toBeGreaterThan(THREADS * 4)
    expect(c.titles[`threads:${large.rows[0]!.thread}`]).toBe('S')
  }, 60_000)
})

describe('the widest custom object', () => {
  it.each([0, 28, 30, 58, 60, 88])('reads and judges the reference in position %i', async (position) => {
    await kit.reset()
    const person = await kit.contact('Ann')
    const other = await kit.company('Acme')
    const only = await kit.custom('wide__c', { [`ref_${position}`]: person })
    // The same reference, and a company in the last odd position: it points at something kept.
    await kit.custom('wide__c', { [`ref_${position}`]: person, ref_89: other })
    // And one whose archived reference, the 91st, names a company.
    await kit.custom('wide__c', { [`ref_${position}`]: person, old_ref: other })
    const c = await kit.classify(person)
    expect(c.unless_kept.custom_records).toEqual([{ type: 'wide__c', id: only }])
  })
})

describe('read-only', () => {
  it('writes no row and no event', async () => {
    const { person } = await seed(3, 3)
    await kit.mail(['p0@person.test', 'bob@other.test'])
    await kit.request({ contact_id: person })
    await kit.blocked('p0@person.test')
    const before = await snapshot()
    expect(before.events.length).toBeGreaterThan(0)
    const c = await kit.classify(person)
    expect(c.unless_kept.threads).toHaveLength(3)
    expect(await snapshot()).toEqual(before)
  })
})
