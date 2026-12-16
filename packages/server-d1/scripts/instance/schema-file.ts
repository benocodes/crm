// The schema file on the tooling side ([[CORE315]] D26 to D30, [[CORE543]]): validate the file before any write, derive its digest, read the live `__c` schema through wrangler, plan the apply, and compare the file with what
// the live Worker reports. Pure and synchronous where it can be; every wrangler call stays in `upgrade.ts`, which hands this module a row reader.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  fillDropCounts,
  fillRebuildCounts,
  liveSchemaFrom,
  planApply,
  requiredViolations,
  violationRefusals,
  type ApplyPlan,
  type DropEntry,
  type RebuildEntry,
  type LiveSchema,
  type Refusal,
} from '../../../api/src/custom/apply.js'
import { DeclarationError, type ObjectDeclaration } from '../../../api/src/custom/declaration.js'
import type { DropDeclarations } from '../../../api/src/custom/drop.js'
import type { ExtendDeclarations } from '../../../api/src/custom/extend.js'
import { literal } from '../../../api/src/custom/ddl.js'
import { parseSchemaFile } from '../../../api/src/custom/schema-file.js'
import type { DeployMode } from './upgrade.js'
import { InstanceRefusal } from './types.js'

/** The Text module's name: the release-built `worker.js` imports it by exactly this ([[CORE543]] P7). */
export const SCHEMA_FILE_MODULE = 'vibase.schema.json'
/** What a deploy with no file attaches ([[CORE315]] D27). */
export const EMPTY_SCHEMA_FILE = '{"version":1,"define":{}}\n'

export interface SchemaFileRun {
  /** Absolute. */
  path: string
  bytes: Buffer
  digest: string
  objects: Record<string, ObjectDeclaration>
  /** The file's extension fields of the built-ins ([[CORE561]]); `{}` when it has none. */
  extend: ExtendDeclarations
  /** What the file drops ([[CORE1042]]); empty when it has no `drop`. */
  drop: DropDeclarations
}
/** What a `/health` says of the attached file ([[CORE543]] P1, [[1000]]): `null` none, `{digest}` a file, `{digest, error}` a file the Worker could not load. Names are never on `/health`; the run's own names come from the local file. */
export type LiveSchemaFile = null | { digest: string } | { digest: string; error: string }

export const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** Reads and validates the file with the validator the Worker uses; a refusal names the path and the rule code ([[CORE543]] D26). */
export function loadSchemaFile(path: string): SchemaFileRun {
  const abs = resolve(path)
  let bytes: Buffer
  try {
    bytes = readFileSync(abs)
  } catch {
    throw new InstanceRefusal(`cannot read the schema file ${abs}`)
  }
  try {
    const file = parseSchemaFile(bytes.toString('utf8'))
    return {
      path: abs,
      bytes,
      digest: sha256Hex(bytes),
      objects: file.objects,
      extend: file.extend ?? {},
      drop: file.drop ?? { objects: [], fields: {} },
    }
  } catch (e) {
    if (e instanceof DeclarationError)
      throw new InstanceRefusal(`${abs}: ${e.rule}${e.path ? ` at ${e.path}` : ''}: ${e.message}`)
    throw e
  }
}

/** The extension fields a run declares, sorted `<object>.<name>__c` (what the Worker reports as `fields`). */
export const runFields = (run: SchemaFileRun): string[] =>
  Object.entries(run.extend)
    .flatMap(([object, declared]) => Object.keys(declared).map((name) => `${object}.${name}`))
    .sort()
/** True when the run is a file in the Worker's sense ([[CORE561]] P3): it declares an object or an extension field. The deliberate drop is a file with neither. */
export const isFile = (run: SchemaFileRun | null): boolean =>
  run !== null && (Object.keys(run.objects).length > 0 || runFields(run).length > 0)

/** The digest a run attaches: `null` when there is no file or it declares no objects and no extension fields (the Worker reports `null` for both, P1, P2). */
export const runDigest = (run: SchemaFileRun | null): string | null => (run !== null && isFile(run) ? run.digest : null)

/** `/health.schema` as the tooling reads it: no key (an older build) is none, an unreadable shape is none, an error marker is a file the Worker could not load (P1). Any `objects`/`fields` an older build still sends are ignored. */
export function liveSchemaFileOf(health: unknown): LiveSchemaFile {
  const e = (health as { schema?: unknown } | null | undefined)?.schema
  if (typeof e !== 'object' || e === null) return null
  const { digest, error } = e as { digest?: unknown; error?: unknown }
  if (typeof digest !== 'string') return null
  return typeof error === 'string' ? { digest, error } : { digest }
}

const names = (objects: string[]): string =>
  `${objects.length} object${objects.length === 1 ? '' : 's'}: ${objects.join(', ')}`
/** What a file holds, in words: its objects, and its extension fields when it has any. */
const holds = (objects: string[], fields: string[]): string =>
  [
    ...(objects.length > 0 || fields.length === 0 ? [names(objects)] : []),
    ...(fields.length > 0 ? [`fields: ${fields.join(', ')}`] : []),
  ].join('; ')
const liveText = (live: LiveSchemaFile): string =>
  live === null ? 'none' : 'error' in live ? `${live.digest} (invalid: ${live.error})` : live.digest
const runText = (run: SchemaFileRun | null): string =>
  run === null
    ? 'none'
    : !isFile(run)
      ? `${run.digest} (no objects, no extend fields)`
      : `${run.digest} (${holds(Object.keys(run.objects), runFields(run))})`

/** The line `status` prints. */
export const liveSchemaFileLine = (live: LiveSchemaFile): string => `schema: ${liveText(live)}`
/** [[DX956]] D4: the line `status` adds for the instance folder's `vibase.schema.json` (`null`: no such file). */
export const folderSchemaFileLine = (run: SchemaFileRun | null): string =>
  `schema file in the folder: ${run === null ? 'none (vibase.schema.json is missing)' : runText(run)}`
/** The plan line naming both digests (D29). */
export const schemaFileLine = (live: LiveSchemaFile, run: SchemaFileRun | null): string =>
  `schema: live ${liveText(live)} -> run ${runText(run)}`

/** The refusal text, or `null` ([[CORE543]] D29): the live Worker has a file (or one it could not load) and this run has none, so the deploy would drop it silently. */
export function schemaFileGuard(live: LiveSchemaFile, run: SchemaFileRun | null, mode: DeployMode): string | null {
  if (live === null || run !== null) return null
  const what =
    'error' in live
      ? `a schema file it could not load (digest ${live.digest})`
      : `a schema file (digest ${live.digest})`
  const drop = `a file with an empty define and no extend (${EMPTY_SCHEMA_FILE.trim()}) drops it on purpose`
  return mode === 'redeploy'
    ? `the live Worker carries ${what} and this run has none: it would be dropped. Pass --schema <path> to attach one, or put one in the instance folder as vibase.schema.json (${drop})`
    : `the live Worker carries ${what} and the instance folder has no vibase.schema.json: ${mode} would drop it. Put the file in the folder (${drop}), or run vibase-server redeploy --schema <path> for one run`
}

/** True when `/health` shows what this run attached (P4): none and none, or the same digest and no error. */
export function schemaFileMatch(live: LiveSchemaFile, expect: string | null): boolean {
  if (expect === null) return live === null
  return live !== null && !('error' in live) && live.digest === expect
}

/** The statement with each `?` replaced by the literal of its bind (wrangler's `--command` takes no binds); a name goes in as a quoted literal, never as SQL. */
export function inlineBinds(sql: string, binds: unknown[]): string {
  let i = 0
  return sql.replace(/\?/g, () => literal(binds[i++] as string | number | boolean))
}

export type SqlReader = (sql: string) => unknown[] | Promise<unknown[]>
/** The live `__c` schema through `readSql`, one read per statement (P8): the library's own reader over a transport with no binds. */
export const readRemoteLiveSchema = (readSql: SqlReader): Promise<LiveSchema> =>
  liveSchemaFrom(async <T>(sql: string, ...binds: unknown[]) => (await readSql(inlineBinds(sql, binds))) as T[])

export interface RemotePlan {
  plan: ApplyPlan
  /** The plan's own refusals and one `unique_violation` per value a new unique index would refuse. */
  refused: Refusal[]
}
/** The plan and the violation reads against the live schema, before any write (P2). */
export async function planRemote(
  objects: Record<string, ObjectDeclaration>,
  extend: ExtendDeclarations,
  readSql: SqlReader,
  drop?: DropDeclarations,
): Promise<RemotePlan> {
  const plan = planApply(objects, await readRemoteLiveSchema(readSql), extend, drop)
  const refused = [...plan.refused]
  for (const r of plan.reads)
    refused.push(...violationRefusals(r, (await readSql(r.sql)) as { value: unknown; ids: unknown }[]))
  // [[CORE1042]] D6: what a drop deletes is read here, before any write, so the plan and `--dry-run` show it.
  await fillDropCounts(plan, async (sql) => (await readSql(sql)) as { n: unknown }[])
  // [[CORE1062]] D9, D3: the rebuilds' sizes and the rows an optional field made required would leave empty, read before any write too.
  await fillRebuildCounts(plan, async (sql) => (await readSql(sql)) as { n: unknown }[])
  refused.push(...requiredViolations(plan))
  return { plan, refused }
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`
/** [[CORE1042]] D6: one line per live object or field the run deletes, with what goes with it (nothing is printed for a name that is not live). */
export const dropText = (d: DropEntry): string =>
  d.field === undefined
    ? `${d.object} (${plural(d.rows ?? 0, 'row')}, ${plural(d.associations ?? 0, 'association row')})`
    : `${d.object}.${d.field} (${plural(d.values ?? 0, 'value')})`
/** [[CORE1062]] D9: one line per table the run rebuilds: the table, how many rows it copies and why. */
export const rebuildText = (r: RebuildEntry): string =>
  `${r.object} (${plural(r.rows ?? 0, 'row')}): ${r.changes.join('; ')}`
/** [[CORE1062]] D3: the rows a default fills when an optional field becomes required. */
export const fillText = (r: RebuildEntry, f: RebuildEntry['fills'][number]): string =>
  `${r.object}.${f.field} (${plural(f.rows ?? 0, 'row')} ${f.rows === 1 ? 'gets' : 'get'} default ${f.default})`
const list = (items: string[]): string => (items.length === 0 ? 'none' : items.join(', '))
/** The plan lines `--dry-run` and the question print (P2). */
export function planLines(p: RemotePlan): string[] {
  const { plan } = p
  return [
    `schema plan: ${plan.statements.length} statement${plan.statements.length === 1 ? '' : 's'}`,
    `  create: ${list(plan.created)}`,
    `  add: ${list(plan.added.map((a) => `${a.object}.${a.field}`))}`,
    `  index: ${list(plan.indexed.map((i) => i.index))}`,
    `  unindex: ${list(plan.unindexed.map((i) => i.index))}`,
    ...plan.dropped.map((d) => `  drop: ${dropText(d)}`),
    ...plan.resumed.map(
      (k) =>
        `  resume: ${k} (an interrupted rebuild is finished first: the rows ${k}__hold holds that ${k} lacks are copied back)`,
    ),
    ...plan.rebuilt.map((r) => `  rebuild: ${rebuildText(r)}`),
    ...plan.rebuilt.flatMap((r) => r.fills.map((f) => `  fill: ${fillText(r, f)}`)),
    ...plan.statements.map((s) => `  sql: ${s.replace(/\s+/g, ' ')}`),
  ]
}
/** The refusal text of a plan that cannot run: one line per refusal, by rule code. */
export const refusalText = (refused: Refusal[]): string =>
  `the schema file cannot be applied (nothing was changed):\n${refused.map((r) => `  ${r.rule}: ${r.message}`).join('\n')}`

/** The statements as the `--file` content: each ends in `;` and a newline. */
export const statementsFile = (statements: string[]): string => `${statements.map((s) => `${s};`).join('\n')}\n`

/** The rows of `wrangler d1 execute --json`'s output ([[CORE543]] P8). */
export function rowsOf(stdout: string): unknown[] {
  let json: unknown
  try {
    json = JSON.parse(stdout)
  } catch {
    throw new Error('unreadable output from wrangler d1 execute')
  }
  const error = (json as { error?: { text?: unknown; notes?: { text?: unknown }[] } } | null)?.error
  if (error) {
    const notes = Array.isArray(error.notes)
      ? error.notes.map((n) => (typeof n?.text === 'string' ? n.text : '')).join(' ')
      : ''
    throw new Error(
      `wrangler d1 execute failed: ${notes || (typeof error.text === 'string' ? error.text : 'unknown error')}`,
    )
  }
  const results = Array.isArray(json) ? (json[0] as { results?: unknown } | undefined)?.results : undefined
  if (!Array.isArray(results)) throw new Error('unexpected output shape from wrangler d1 execute')
  return results
}
