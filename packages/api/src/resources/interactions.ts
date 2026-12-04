import { sql, type SqlBool } from 'kysely'
import { z } from 'zod'
import { readMaybe } from '@vibase/storage'
import { ApiError } from '../errors.js'
import { deleteInteractionOperation } from '../identity/cascades.js'
import { CHANNELS, INTERACTION_KINDS, LOGGABLE_INTERACTION_KINDS } from '../vocabularies.js'
import { definePreparedResource, type PreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { logInteraction, updateLoggedInteraction } from './interaction-log.js'

const lower = (v: unknown) => (v as string).toLowerCase()
/** [[CORE135]] D1: where an interaction came from, held by the `interactions_origin` CHECK (a closed fact, not a vocabulary). */
const ORIGINS = ['captured', 'logged'] as const

const direction = z.enum(['inbound', 'outbound'])
const role = z.enum(['from', 'to', 'cc', 'bcc'])
/** The bounds of the `interactions_summary_length` and `interactions_external_ref_length` CHECKs (migration `0002`). */
export const SUMMARY_MAX = 2000
export const EXTERNAL_REF_MAX = 500
export const PARTICIPANTS_MAX = 50

/** `interactions.create` ([[CORE135]] D5 to D8): a logged touch. `summary` is the only text on the row. */
const create = z.strictObject({
  kind: z.enum(LOGGABLE_INTERACTION_KINDS).describe('What happened. A message or reaction cannot be logged.'),
  channel: z.enum(CHANNELS).describe('Where it happened.'),
  direction: direction.describe('outbound: we initiated it; inbound: they did.'),
  occurred_at: z.iso
    .datetime({ offset: true })
    .describe(
      'When it happened, ISO-8601 with Z or an offset; stored as UTC. 400 occurred_in_future when more than five minutes ahead.',
    ),
  participants: z
    .array(z.strictObject({ identity_id: z.uuid(), role }))
    .min(1)
    .max(PARTICIPANTS_MAX)
    .describe(
      'Who took part, by identity: whoever initiated is from, everyone else to. At least one must not be an own identity; no (identity_id, role) pair twice.',
    ),
  summary: z.string().min(1).max(SUMMARY_MAX).optional().describe('A short text of what happened.'),
  external_ref: z
    .string()
    .min(1)
    .max(EXTERNAL_REF_MAX)
    .optional()
    .describe(
      'Your own reference for this touch, unique per channel, so a retry is not logged twice: a repeat answers 409 interaction_exists naming the first.',
    ),
})

/** `interactions.update` ([[CORE135]] D9): any create field but `external_ref` (create-only, D7), at least one. `null` clears the summary. */
const update = create
  .omit({ external_ref: true, summary: true })
  .extend({
    summary: z
      .string()
      .min(1)
      .max(SUMMARY_MAX)
      .nullable()
      .describe('A short text of what happened. null clears it; left out, it stays.'),
  })
  .partial()

// The definition, for the overrides below to build their operations from: assigned right after `definePreparedResource` returns.
let self: PreparedResource<any, any> | undefined

/**
 * Captured by a connected channel, or logged through `interactions.create` ([[CORE847]]; [[CORE25]] D26 amended, [[CORE135]] D4), and only then corrected or deleted ([[CORE848]] D9): who did what with whom and when. `deleted_at` stays off the record ([[CORE135]] D1a). Participants are identities embedded
 * ordered by role then identity id. `identity_id` and `contact_id` are custom filters (D51): `contact_id` follows the
 * identities that are live NOW, so after a merge the survivor owns the interactions and a deleted identity drops out.
 */
const definition = definePreparedResource({
  surface: 'api',
  name: 'interactions',
  eventName: 'interaction',
  table: 'interactions',
  associable: true,
  scopeResource: 'interactions',
  operations: ['list', 'get', 'create', 'update', 'delete'],
  notProposable: 'logging a touch has no effect outside Vibase and is not proposable',
  descriptions: {
    create:
      'Log something that happened outside the connected channels: a call, a meeting, a DM, a follow, a connection request or a comment (never something planned: that is a task). Participants are identities: resolve or create them first (identities.resolve, identities.create). Meeting notes and transcripts go in a note linked to the interaction. Example: vibase interactions create --kind call --channel phone --direction outbound --occurred-at 2026-01-02T10:00:00Z --participants \'[{"identity_id":"<id>","role":"to"}]\'',
    update:
      'Correct a logged interaction: any field of create but external_ref, at least one. participants replaces the whole list. A captured interaction cannot be changed (409 interaction_captured). Example: vibase interactions update <id> --summary "Agreed to a demo"',
    delete:
      'Delete a logged interaction, for a touch that did not happen or was logged by mistake: it leaves every read and its associations go with it. A captured interaction cannot be deleted (409 interaction_captured). Example: vibase interactions delete <id>',
  },
  create,
  update,
  createOnly: { external_ref: '' },
  override: {
    create: (env, input) => logInteraction(self!, env, input),
    update: (env, input) => {
      const { id, body } = input as { id: string; body: unknown }
      return updateLoggedInteraction(self!, env, id, body)
    },
    delete: (env, id) => deleteInteractionOperation(self!, env, id as string),
  },
  // [[CORE135]] D9, [[CORE573]] D11: a captured row is what a provider said. Refused from the plan read, and asserted again at commit.
  hold: ({ qc, id }) => ({
    read: readMaybe(qc.db.selectFrom('interactions').select('interactions.origin').where('interactions.id', '=', id!)),
    refuse: (row) => {
      if (row?.origin === 'captured')
        throw new ApiError(409, 'interaction_captured', 'a captured interaction cannot be changed or deleted')
    },
    guard: () => sql<SqlBool>`"interactions"."origin" = 'logged'`,
  }),
  record: z.object({
    id: z.uuid(),
    kind: z.enum(INTERACTION_KINDS),
    channel: z.enum(CHANNELS),
    direction,
    occurred_at: z.string(),
    origin: z.enum(ORIGINS),
    summary: z.string().nullable(),
    external_ref: z.string().nullable(),
    thread_id: z.uuid().nullable(),
    message_id: z.uuid().nullable(),
    participants: z.array(
      z.object({
        identity_id: z.uuid(),
        role,
        name: z.string().nullable(),
      }),
    ),
    created_by: z.uuid(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
  embed: {
    participants: {
      table: 'interaction_participants',
      key: 'interaction_id',
      columns: ['identity_id', 'role', 'name'],
      orderBy: ['role', 'identity_id'],
    },
  },
  filters: {
    kind: { schema: z.enum(INTERACTION_KINDS) },
    channel: { schema: z.enum(CHANNELS) },
    direction: { schema: direction },
    origin: { schema: z.enum(ORIGINS) },
    thread_id: { schema: z.uuid(), normalize: lower },
    message_id: { schema: z.uuid(), normalize: lower },
  },
  customFilters: {
    identity_id: {
      schema: z.uuid(),
      normalize: lower,
      where: (_qc, value) =>
        sql<boolean>`exists (select 1 from "interaction_participants" as "p" where "p"."interaction_id" = "interactions"."id" and "p"."identity_id" = ${value as string})`,
    },
    contact_id: {
      schema: z.uuid(),
      normalize: lower,
      where: (_qc, value) =>
        sql<boolean>`exists (select 1 from "interaction_participants" as "p" join "identities" as "i" on "i"."id" = "p"."identity_id" where "p"."interaction_id" = "interactions"."id" and "i"."contact_id" = ${value as string} and "i"."deleted_at" is null)`,
    },
  },
})
self = definition

export const interactions = withColumnFilters(withColumnSorts(definition, ['occurred_at']))
