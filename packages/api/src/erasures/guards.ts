// [[CORE875]] D16, [[CORE898]] 898.4: what the erasure's units assert at commit about the rows they judged by. Shared by the engine and the request unit.
import { sql, type SqlBool } from 'kysely'
import { assertStep, jsonRows, type QueryContext, type Step } from '@vibase/storage'
import { REF_ARRAY_SIZE } from './classify.js'

/** The rows `current` selects (one `fp` text each) are exactly those that were read: none new, none gone, none changed. */
export function unchanged(
  qc: QueryContext,
  current: { as(alias: string): unknown },
  read: readonly { fp: string }[],
): Step {
  const now = () => current.as('c') as never
  const then = jsonRows(
    qc,
    'r',
    { fp: 'text' },
    read.map(({ fp }) => ({ fp })),
  )
  return assertStep(
    qc,
    sql<SqlBool>`(select count(*) from ${now()}) = ${read.length}
      and not exists (select 1 from ${now()} where "c"."fp" not in (select "r"."fp" from ${then}))`,
  )
}

/** One text of these columns, in arrays of at most 30: D1 limits a function's arguments, and a custom object has up to 90 fields. */
export const fingerprint = (table: string, columns: readonly string[]) =>
  sql<string>`${sql.join(
    Array.from(
      { length: Math.ceil(columns.length / REF_ARRAY_SIZE) },
      (_, i) =>
        sql`json_array(${sql.join(columns.slice(i * REF_ARRAY_SIZE, (i + 1) * REF_ARRAY_SIZE).map((c) => sql.ref(`${table}.${c}`)))})`,
    ),
    sql` || `,
  )}`
