import { sql } from 'kysely'
import { z } from 'zod'
import { CHANNELS, INTERACTION_KINDS } from '../vocabularies.js'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'

const lower = (v: unknown) => (v as string).toLowerCase()
/** [[CORE135]] D1: where an interaction came from, held by the `interactions_origin` CHECK (a closed fact, not a vocabulary). */
const ORIGINS = ['captured', 'logged'] as const

/**
 * Read-only ([[CORE25]] D26), `interactions:read`: who did what with whom and when. `deleted_at` stays off the record ([[CORE135]] D1a). Participants are identities embedded
 * ordered by role then identity id. `identity_id` and `contact_id` are custom filters (D51): `contact_id` follows the
 * identities that are live NOW, so after a merge the survivor owns the interactions and a deleted identity drops out.
 */
export const interactions = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'api',
      name: 'interactions',
      eventName: 'interaction',
      table: 'interactions',
      associable: true,
      scopeResource: 'interactions',
      operations: ['list', 'get'],
      record: z.object({
        id: z.uuid(),
        kind: z.enum(INTERACTION_KINDS),
        channel: z.enum(CHANNELS),
        direction: z.enum(['inbound', 'outbound']),
        occurred_at: z.string(),
        origin: z.enum(ORIGINS),
        summary: z.string().nullable(),
        external_ref: z.string().nullable(),
        thread_id: z.uuid().nullable(),
        message_id: z.uuid().nullable(),
        participants: z.array(
          z.object({
            identity_id: z.uuid(),
            role: z.enum(['from', 'to', 'cc', 'bcc']),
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
        direction: { schema: z.enum(['inbound', 'outbound']) },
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
    }),
    ['occurred_at'],
  ),
)
