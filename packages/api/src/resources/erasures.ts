import { z } from 'zod'
import { LEFT_TO_YOU, OUT_OF_REACH } from '../erasures/descriptions.js'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { withColumnSorts } from '../storage/sorts.js'
import { jobFailureDerived, jobFailureSchema } from './job-failure.js'

const record = z.object({
  id: z.uuid(),
  contact_ids: z
    .array(z.uuid())
    .describe('The person’s contacts: the one asked for first, then every contact merged into it.'),
  identity_ids: z.array(z.uuid()).describe('The person’s identities.'),
  status: z.enum(['queued', 'done']).describe('queued until the work is finished, done once it is.'),
  created_by: z.uuid().describe('The person who asked for the erasure.'),
  created_at: z.string(),
  updated_at: z.string().describe('When the status last changed.'),
  finished_at: z.string().nullable().describe('When the erasure finished; null until done.'),
  failure: jobFailureSchema,
})
export type ErasureRecord = z.infer<typeof record>

/**
 * The record of an erasure ([[CORE875]] D19, [[CORE897]]): read-only here, under `contacts:read`, ids only. `erasures.create` (`erasures/request.ts`) queues one. The table's
 * `contact_id`, `progress` and lease columns are machinery, so no read, filter, sort or event carries them. Four facts of its error columns are the one derived field `failure` ([[CORE932]], `job-failure.ts`): read only, never in an event. D1 only.
 */
export const erasures = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'meta',
      name: 'erasures',
      eventName: 'erasure',
      // Written by the request and its run.
      emits: ['created', 'updated'],
      table: 'erasures',
      scopeResource: 'contacts',
      d1Only: true,
      operations: ['list', 'get'],
      descriptions: {
        list: `Erasures of a person's data: which contact and identity ids went, who asked and whether it has finished (queued, done). Ids only, so a copy of the CRM kept elsewhere can erase its own by id. Filter by status. Example: vibase erasures list --status eq.done. ${OUT_OF_REACH} ${LEFT_TO_YOU}`,
        get: `One erasure; read it again to follow its status. Example: vibase erasures get <id>. ${OUT_OF_REACH} ${LEFT_TO_YOU}`,
      },
      record,
      derived: { failure: jobFailureDerived },
    }),
    [],
  ),
)
