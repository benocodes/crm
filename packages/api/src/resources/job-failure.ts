import { sql } from 'kysely'
import { z } from 'zod'
import { JOB_ERROR_CODES } from '../jobs/job-error-codes.js'
import type { DerivedDecl } from '../storage/definition.js'

// [[CORE932]] ([[CORE919]] D11, 932.1 to 932.4): what a purge or an erasure says of a run that keeps failing, on the record owners and agents already read. It is a
// derived field (read only, computed from the record's own row when read, never in an event: the four columns change without an event, [[CORE929]] D17).
// `null` while `failures` is 0 and once the record is `done`. No message, key or address: the code is a class (`JOB_ERROR_CODES`). Not filterable, not sortable.

/** The text schema.get and the resource docs give the field. */
export const JOB_FAILURE_DESCRIPTION = `Why the last attempt failed, while Vibase keeps retrying: { code, at, attempts, retry_at }, where code is a class (${JOB_ERROR_CODES.join(', ')}), at is when the last attempt failed, attempts is how many attempts in a row have failed and retry_at is when the next one may start. Null when the last attempt did not fail and once the record is done. Never a message, a key or an address. Derived, read-only.`

export const jobFailureSchema = z
  .object({
    code: z.enum(JOB_ERROR_CODES).describe('The class of the last failure; never a message.'),
    at: z.string().describe('When the last attempt failed.'),
    attempts: z.number().int().describe('How many attempts in a row have failed.'),
    retry_at: z.string().describe('When the next attempt may start.'),
  })
  .nullable()
  .optional()
  .describe(JOB_FAILURE_DESCRIPTION)

/** The `derived` entry both job resources declare, read from the record's own row. */
export const jobFailureDerived: DerivedDecl<'json'> = {
  kind: 'json',
  expression: (_qc, parent) =>
    sql`(case when ${parent('failures')} > 0 and ${parent('status')} <> 'done' then json_object('code', ${parent('last_error_code')}, 'at', ${parent('last_error_at')}, 'attempts', ${parent('failures')}, 'retry_at', ${parent('retry_at')}) end)`,
}
