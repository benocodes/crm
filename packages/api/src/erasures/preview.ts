// [[CORE885]] ([[CORE875]] D10, D11, 885.2 to 885.6) and [[CORE921]] (D11 as amended, 921.6 to 921.8): `erasures.preview`, what erasing one person would do, as
// counts by type: no item lists, no titles, no cut. A READ: no row, no event. It reveals everything about the person, so it takes the same authority as the request
// (D10): a workspace owner, a person in a signed-in session. The classification is `classify.ts`'s; this file is who may ask, the wire shape and the counts.
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { defineOperation, readAll, unit, type Found, type QueryContext, type Read } from '@vibase/storage'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import { parseInput } from '../resources/define.js'
import type { PreparedEnv } from '../storage/definition.js'
import { classifyErasure, type ErasureClassification, type ErasureDefinitions } from './classify.js'
import { LEFT_TO_YOU, OUT_OF_REACH } from './descriptions.js'

const body = z.strictObject({ contact_id: z.string().describe('The contact to erase, live or deleted.') })

const count = z.number().int().nonnegative()
const identity = { identity_id: z.uuid(), kind: z.string(), value: z.string() }
/** A number per record type (921.6). */
const byType = (description: string) => z.record(z.string(), count).describe(description)

/** D11's `counts` (921.6): `erasures.create` takes it back as `expected_counts` and compares it whole (921.37). */
export const countsSchema = z
  .strictObject({
    erase: byType(
      'What will be erased, by record type: contacts, identities, threads (one per conversation, whole), interactions (logged), calendar_events (meetings only between them and the team, whole), notes, tasks and each declared custom object, 0 when there is none.',
    ),
    keep: byType(
      'The kept records the person took part in or was linked to, by record type, each counted once: threads, interactions, calendar_events (meetings with others, which lose the person), deals, companies, notes, tasks, action_requests, action_executions and each declared custom object, 0 when there is none; any other type only when it has some.',
    ),
    cleared: z
      .strictObject({
        participants: count.describe(
          'Their entries on conversations and logged interactions, and their attendee rows on kept meetings.',
        ),
        links: count,
        blocked_senders: count.describe('A block on their address is erased too, so their mail is captured again.'),
        anchored_requests: count,
        references_to_null: count.describe('References to them from kept records, set to null.'),
      })
      .describe('The rows naming the person that are removed from, or nulled in, what is kept.'),
  })
  .describe('Complete numbers, compared whole by erasures.create. Nothing is listed.')
export type PreviewCounts = z.infer<typeof countsSchema>

export const previewSchema = z.strictObject({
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
  counts: countsSchema,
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
export type Preview = z.infer<typeof previewSchema>

const DESCRIPTION = [
  'Shows what erasing one person would do, as counts by record type (nothing is listed), and writes nothing. Send contact_id. A contact merged into another is not the person: preview the survivor.',
  'Who may call it: a workspace owner, a person in a signed-in session, with contacts:write. Refusals: 401 without a credential; agents (API keys and agent accounts) 403 user_required; MCP connectors and the vibase CLI, like every token issued to an OAuth client, 403 session_required; a member who is not a workspace owner 403 owner_required; 404 not_found for an unknown contact; 409 contact_merged, naming the survivor. It cannot be proposed. On an instance with no signed-in people (--auth none) it is unavailable.',
  OUT_OF_REACH,
  LEFT_TO_YOU,
].join(' ')

/** D11's zero-filled types, then any other type that has some (921.6). */
function tally(zeroFilled: readonly string[], records: readonly { type: string }[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(zeroFilled.map((type) => [type, 0]))
  const others: Record<string, number> = {}
  for (const { type } of records) {
    if (Object.hasOwn(counts, type)) counts[type]! += 1
    else others[type] = (others[type] ?? 0) + 1
  }
  for (const type of Object.keys(others).sort()) counts[type] = others[type]!
  return counts
}

/** The counts of a classification (921.6): every type an erasure can remove or keep, zero-filled, and what is cleared from what is kept. */
export function countsOf(c: ErasureClassification, definitions: ErasureDefinitions): PreviewCounts {
  const custom = definitions.definitions.map((d) => String(d.table))
  const of = (type: string, ids: readonly string[]) => ids.map((id) => ({ type, id }))
  const keep = tally(
    [
      'threads',
      'interactions',
      'calendar_events',
      'deals',
      'companies',
      'notes',
      'tasks',
      'action_requests',
      'action_executions',
      ...custom,
    ],
    c.kept,
  )
  keep.action_requests = c.kept_counts.action_requests
  keep.action_executions = c.kept_counts.action_executions
  return {
    erase: tally(
      ['contacts', 'identities', 'threads', 'interactions', 'calendar_events', 'notes', 'tasks', ...custom],
      [
        ...of('contacts', c.always.contacts),
        ...of('identities', c.always.identities),
        ...c.always.custom_records,
        ...of('threads', c.unless_kept.threads),
        ...of('interactions', c.unless_kept.interactions),
        ...of('calendar_events', c.unless_kept.calendar_events),
        ...of('notes', c.unless_kept.notes),
        ...of('tasks', c.unless_kept.tasks),
        ...c.unless_kept.custom_records,
      ],
    ),
    keep,
    cleared: {
      participants: c.always.participants.length + c.attendees_cleared,
      links: c.always.links.length,
      blocked_senders: c.always.blocked_senders.length,
      anchored_requests: c.always.action_requests.length,
      references_to_null: c.references_to_null.length,
    },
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

/** The classifier's answer as it goes on the wire (921.6). */
export function wire(c: ErasureClassification, definitions: ErasureDefinitions): Omit<Preview, 'queued_ahead'> {
  return {
    person: c.person,
    team: c.team,
    outside: c.outside,
    counts: countsOf(c, definitions),
    blockers: c.blockers,
  }
}

/** D10: after the session and scope checks of the executor, the caller owns the workspace. Judged before the input (885.3). */
export function requireWorkspaceOwner(env: PreparedEnv) {
  if (env.role !== 'owner') throw new ApiError(403, 'owner_required', 'only an owner of the workspace may do this')
}

/** The preview of a classification, as the wire has it; `erasures.create` answers `409 preview_changed` with it too. */
export const previewOperation = (classification: ErasureClassification, definitions: ErasureDefinitions) =>
  defineOperation<Preview>({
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
    response: { status: 200, schema: previewSchema },
    prepare: async (env, input, ctx) => {
      requireWorkspaceOwner(env)
      const { contact_id } = parseInput(body, input.body)
      const classification = await classifyErasure(ctx!.read, String(contact_id), definitions)
      return previewOperation(classification, definitions)
    },
  }
}
