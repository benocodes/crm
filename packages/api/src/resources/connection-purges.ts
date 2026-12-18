import { z } from 'zod'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { jobFailureDerived, jobFailureSchema } from './job-failure.js'

/** The names of a finished purge's counts ([[CHN857]] D18). The engine tallies them in `progress`; a name absent there is 0. */
export const PURGE_COUNT_NAMES = [
  'messages_removed',
  'messages_detached',
  'threads_removed',
  'interactions_removed',
  'files_removed',
  'objects_deleted',
  'events_scrubbed',
  'links_removed',
  'requests_detached',
  'calendar_events_removed',
  'calendar_events_detached',
] as const
export type PurgeCounts = Record<(typeof PURGE_COUNT_NAMES)[number], number>

const count = (description: string) => z.number().int().describe(description)
const counts = z.object({
  messages_removed: count('Messages removed: only this mailbox held them.'),
  messages_detached: count('Messages kept because another mailbox or a form also holds them.'),
  threads_removed: count('Threads removed.'),
  interactions_removed: count('Captured interactions removed.'),
  files_removed: count('Attachment files removed.'),
  objects_deleted: count('Stored objects (message bodies and attachment bytes) deleted.'),
  events_scrubbed: count('Events of removed records emptied of their content.'),
  links_removed: count('Links to removed records removed.'),
  requests_detached: count('Action requests that no longer point at a removed record.'),
  // Optional: a purge that finished before meetings were counted stored neither name.
  calendar_events_removed: count('Meetings removed: only this mailbox reported them.').optional(),
  calendar_events_detached: count('Meetings kept because another connection also reports them.').optional(),
})

const record = z.object({
  id: z.uuid(),
  provider: z
    .string()
    .min(1)
    .describe(
      "The provider of the purged account: 'google', or the provider id of the connector whose connection it was.",
    ),
  account_id: z.string().describe("The provider's stable id for the account whose mail is removed."),
  connection_id: z.uuid().describe('The connection the purge was asked on.'),
  mailbox: z.string().describe("The mailbox's address."),
  status: z
    .enum(['queued', 'running', 'done'])
    .describe('queued until it starts, running while it removes mail, done once nothing of the mailbox is left.'),
  counts: counts.nullable().describe('How much went, once done; null before.'),
  created_by: z.uuid().describe('The person who asked for the purge.'),
  created_at: z.string(),
  updated_at: z.string().describe('When the status last changed.'),
  finished_at: z.string().nullable().describe('When the purge finished; null until done.'),
  failure: jobFailureSchema,
})
export type ConnectionPurgeRecord = z.infer<typeof record>

/**
 * The record of a mailbox purge ([[CHN857]] D18, [[CHN860]]): read-only here, under `connections:read`. Its writer is the purge runner
 * (`jobs/job-runner.ts`); the table's `progress` and lease columns are machinery, so no read, filter, sort
 * or event carries them. Four facts of its error columns are the one derived field `failure` ([[CORE932]], `job-failure.ts`): read only, never in an event. D1 only.
 */
export const connectionPurges = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'meta',
      name: 'connection_purges',
      eventName: 'connection_purge',
      // Written by the request and its run.
      emits: ['created', 'updated'],
      table: 'connection_purges',
      scopeResource: 'connections',
      d1Only: true,
      operations: ['list', 'get'],
      descriptions: {
        list: 'Mailbox purges: which mailbox is being, or was, removed from the workspace with its mail, who asked, how far it is (queued, running, done) and, once done, how much went (counts, never content). Filter by status or mailbox. Example: vibase connection-purges list --status eq.running',
        get: 'One mailbox purge; read it again to follow its status. Example: vibase connection-purges get <id>',
      },
      record,
      derived: { failure: jobFailureDerived },
    }),
    [],
  ),
)
