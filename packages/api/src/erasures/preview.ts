// [[CORE885]] ([[CORE875]] D10, D11, 875.75, 885.2 to 885.6): `erasures.preview`, what erasing one person would do. A READ: no row, no event. It reveals everything
// about the person, so it takes the same authority as the request will (D10): a workspace owner, a person in a signed-in session. The classification is
// `classify.ts`'s; this file is who may ask, the wire shape, the cut and the counts.
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { defineOperation, readAll, unit, type Found, type QueryContext, type Read } from '@vibase/storage'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import { parseInput } from '../resources/define.js'
import {
  classifyErasure,
  erasedItems,
  listByType,
  type ErasureClassification,
  type ErasureDefinitions,
} from './classify.js'

const body = z.strictObject({ contact_id: z.string().describe('The contact to erase, live or deleted.') })

const count = z.number().int().nonnegative()
const identity = { identity_id: z.uuid(), kind: z.string(), value: z.string() }
/** One record type's items: at most 500, ordered by id, with whether more were left out (875.75). */
const listing = <T extends z.ZodType>(item: T) =>
  z.array(
    z.strictObject({
      type: z.string().describe('The record type: contacts, threads, notes, a custom object and so on.'),
      items: z
        .array(item)
        .describe('At most 500, ordered by id. Only a listed item can be kept or marked for erasure.'),
      truncated: z.boolean().describe('True when this type has more items than are listed; counts has them all.'),
    }),
  )
const title = z
  .string()
  .nullable()
  .describe('A subject, a note’s title or first line, a record’s name; null when it has none.')

const preview = z.strictObject({
  person: z
    .strictObject({
      contact_id: z.uuid(),
      name: z.string().nullable(),
      contacts: z.array(z.strictObject({ id: z.uuid(), name: z.string().nullable() })),
      identities: z.array(z.strictObject({ id: z.uuid(), kind: z.string(), value: z.string() })),
    })
    .describe('The person: this contact, every contact merged into it, and their identities.'),
  team: z.array(z.strictObject(identity)).describe('Your own identities found in their conversations.'),
  outside: z
    .array(z.strictObject({ ...identity, contact_id: z.uuid().nullable(), contact_name: z.string().nullable() }))
    .describe('The other people’s identities found there. Mark a teammate’s address as your own and preview again.'),
  erase: listing(
    z.strictObject({
      id: z.uuid(),
      title,
      keepable: z.boolean().describe('False: always erased. True: erased unless the owner keeps it.'),
    }),
  ).describe('What will be erased, by record type.'),
  keep_counts: z
    .strictObject({ threads: count, interactions: count, action_requests: count, action_executions: count })
    .describe('Kept: conversations and touches with others, and the requests and executions naming the person.'),
  review: listing(
    z.strictObject({
      id: z.uuid(),
      reasons: z.array(z.enum(['participant', 'linked'])),
      erasable: z.boolean().describe('Whether the owner may mark it for erasure.'),
      title,
    }),
  ).describe('Kept unless the owner marks an item: what the person took part in or was linked to.'),
  review_truncated: z.boolean().describe('True when any review type is truncated.'),
  counts: z
    .record(z.string(), count)
    .describe(
      'Complete numbers, whatever is listed: erase_<type>, review_<type>, review_reason_participant, review_reason_linked, participants, links, blocked_senders (a block on their address is erased too), anchored_requests, references_to_null, keep_threads, keep_interactions, keep_action_requests, keep_action_executions.',
    ),
  blockers: z
    .strictObject({
      archived_references: z.array(z.strictObject({ object: z.string(), field: z.string(), count })),
      connections: z.array(z.strictObject({ identity_id: z.uuid(), connection_id: z.uuid() })),
    })
    .describe(
      'What stands in the way: references held by an archived field or object (declare it again), and a connection using one of their addresses (detach the address from the contact and mark it your own).',
    ),
  queued_ahead: z
    .strictObject({ purges: count, erasures: count })
    .describe('Unfinished mailbox purges and erasures, which would run first.'),
})
type Preview = z.infer<typeof preview>

const DESCRIPTION = [
  'Shows what erasing one person would do, and writes nothing. Send contact_id. A contact merged into another is not the person: preview the survivor.',
  'Who may call it: a workspace owner, a person in a signed-in session, with contacts:write. Refusals: 401 without a credential; agents (API keys and agent accounts) 403 user_required; MCP connectors and the vibase CLI, like every token issued to an OAuth client, 403 session_required; a member who is not a workspace owner 403 owner_required; 404 not_found for an unknown contact; 409 contact_merged, naming the survivor. It cannot be proposed. On an instance with no signed-in people (--auth none) it is unavailable.',
  'Out of reach of an erasure: D1 Time Travel can restore the database to a point before it until its retention lapses (up to 30 days on Workers Paid, 7 on Free), and a restore to before an erasure brings the person back and loses the record of it, so it has to be repeated. The mailbox at Google, agents’ own stores and webhook payloads already delivered are untouched. R2 keeps no versions (the buckets Vibase uses turn none on). A removed row’s bytes may stay in free database pages until reused.',
  'Left to you: Vibase does not search free text for the person, so find and remove mentions of them yourself (in notes, tasks, deals, companies, custom fields and the text of kept messages). Delete the person’s data in Gmail and in every other system that feeds Vibase or holds a copy. Mail left in Gmail can be captured again by a later sync or reconnect, and new mail with them is captured as anyone’s. An opt-out on the contact (do not contact) and a blocked-sender entry for their address are erased with them, so they no longer stop mail or sends. A custom record that requires the person’s contact (a required reference, at any depth) is erased with them, and each one is listed.',
].join(' ')

/** Zero for every type an erasure can remove, so a preview with nothing of a type says so. A review type is counted when something of it is listed. */
function countsOf(c: ErasureClassification, definitions: ErasureDefinitions): Record<string, number> {
  const erase = ['contacts', 'identities', 'threads', 'interactions', 'notes', 'tasks']
  const counts: Record<string, number> = Object.fromEntries(
    [...erase, ...definitions.definitions.map((d) => String(d.table))].map((type) => [`erase_${type}`, 0]),
  )
  const add = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1
  }
  for (const item of erasedItems(c)) add(`erase_${item.type}`)
  counts.review_reason_participant = 0
  counts.review_reason_linked = 0
  for (const item of c.review) {
    add(`review_${item.type}`)
    for (const reason of item.reasons) add(`review_reason_${reason}`)
  }
  return {
    ...counts,
    participants: c.always.participants.length,
    links: c.always.links.length,
    blocked_senders: c.always.blocked_senders.length,
    anchored_requests: c.always.action_requests.length,
    references_to_null: c.references_to_null.length,
    keep_threads: c.kept_counts.threads,
    keep_interactions: c.kept_counts.interactions,
    keep_action_requests: c.kept_counts.action_requests,
    keep_action_executions: c.kept_counts.action_executions,
  }
}

/** 885.6: the jobs an erasure requested now would run after (D24). */
function queuedReads(qc: QueryContext): Record<string, Read> {
  const db = qc.db as never as Kysely<any>
  const unfinished = (table: 'connection_purges' | 'erasures') =>
    readAll(db.selectFrom(table).select(sql<number>`count(*)`.as('n')).where(`${table}.status`, '<>', 'done'))
  return { purges: unfinished('connection_purges'), erasures: unfinished('erasures') }
}
const queuedOf = (found: Found) => {
  const n = (name: string) => Number((found.all(name)[0] as unknown as { n: number }).n)
  return { purges: n('purges'), erasures: n('erasures') }
}

/** The classifier's answer as it goes on the wire (885.4, 885.9). */
function wire(c: ErasureClassification, definitions: ErasureDefinitions): Omit<Preview, 'queued_ahead'> {
  const erase = listByType(erasedItems(c)).map(({ type, items, truncated }) => ({
    type,
    items: items.map((i) => ({ id: i.id, title: c.titles[`${type}:${i.id}`] ?? null, keepable: i.keepable })),
    truncated,
  }))
  const review = listByType(c.review).map(({ type, items, truncated }) => ({
    type,
    items: items.map(({ id, reasons, erasable, title }) => ({ id, reasons, erasable, title })),
    truncated,
  }))
  return {
    person: c.person,
    team: c.team,
    outside: c.outside,
    erase,
    keep_counts: c.kept_counts,
    review,
    review_truncated: review.some((r) => r.truncated),
    counts: countsOf(c, definitions),
    blockers: c.blockers,
  }
}

export function erasurePreviewOperation(definitions: ErasureDefinitions): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'meta',
    name: 'erasures.preview',
    summary: 'Show what erasing a person’s data would do',
    description: DESCRIPTION,
    tags: ['erasures'],
    method: 'post',
    path: '/erasures/preview',
    scope: { resource: 'contacts', action: 'write' },
    sessionOnly: true,
    proposal: {
      eligible: false,
      reason: "erasing a person's data is a workspace owner's own act and is not proposable",
    },
    // The input is read after the caller is judged (885.3).
    validation: 'handler',
    d1Only: true,
    request: { body },
    response: { status: 200, schema: preview },
    prepare: async (env, input, ctx) => {
      if (env.role !== 'owner') throw new ApiError(403, 'owner_required', 'only an owner of the workspace may do this')
      const { contact_id } = parseInput(body, input.body)
      const classification = await classifyErasure(ctx!.read, String(contact_id), definitions)
      return defineOperation<Preview>({
        name: 'erasures.preview',
        mutates: false,
        reads: queuedReads,
        build: (found) =>
          unit({
            steps: [],
            events: [],
            decode: () => ({ ...wire(classification, definitions), queued_ahead: queuedOf(found) }),
          }),
      })
    },
  }
}
