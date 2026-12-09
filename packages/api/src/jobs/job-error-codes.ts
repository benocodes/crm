// [[CORE932]] (932.3): the classes a job's `last_error_code` can hold, in one place. The writers (`job-runner.ts`, `job-step.ts`) are typed by `JobErrorCode`
// and the records' `failure.code` enum is built from this list, so a code cannot be stored without the read schema naming it.
export const JOB_ERROR_CODES = [
  'connection_live',
  'not_found',
  'done',
  'drift',
  'foreign_key',
  'object_store',
  'lapsed',
  'internal',
] as const

/** What `last_error_code` holds: a class, never a message or a key. */
export type JobErrorCode = (typeof JOB_ERROR_CODES)[number]
