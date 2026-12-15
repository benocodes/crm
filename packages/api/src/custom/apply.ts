import type { D1Like } from '@vibase/storage-d1'
import type { FieldDeclaration, FieldKind, ObjectDeclaration } from './declaration.js'
import {
  bagColumnDefinition,
  columnDefinition,
  createTableStatements,
  extensionColumnDefinition,
  fieldIndexStatements,
  hasIdIndex,
  idIndexName,
  ident,
  literal,
} from './ddl.js'
import type { DropDeclarations } from './drop.js'
import { EXTENSIBLE_OBJECTS, type ExtendDeclarations } from './extend.js'

// Apply ([[CORE315]] D11, D32; [[CORE542]]; [[CORE1042]]): makes a D1 database's `__c` tables match the schema file. Three parts (P1): `readLiveSchema` turns a D1 binding into a plain snapshot, `planApply` is a pure function from
// (declarations, snapshot) to the plan, and `applySchemaFile` runs the plan: the violation reads first, then the DDL as one batch, and nothing at all when anything is refused (P2). The live schema is the only state (P3):
// nothing is recorded anywhere, and a second run over an applied schema plans nothing. Apply creates and drops only tables whose name ends `__c` (P7), and drops only what the file's `drop` section names: a live `__c` table or column that the file neither declares nor drops is refused ([[CORE1042]] D2). On the four extensible built-ins its only DDL is `ADD COLUMN`, `CREATE INDEX`, `DROP INDEX` ([[CORE947]] D5) and `DROP COLUMN` of `__c` columns ([[CORE555]] P5, [[CORE1042]] D4).

/** The columns every custom table has and apply never compares ([[CORE315]] D19; `additional_props` is [[CORE318]]'s, P7). */
const BOOKKEEPING = ['id', 'created_by', 'created_at', 'updated_at', 'deleted_at', 'additional_props']
/** D1 allows 100 columns per table (P5). */
export const COLUMN_LIMIT = 100

export interface LiveColumn {
  name: string
  type: string
  notnull: boolean
  /** `pragma_table_info`'s `dflt_value`: the SQL text of the default, or null. */
  default: string | null
}
export interface LiveTable {
  /** The table's `CREATE TABLE` text from `sqlite_master`; `ADD COLUMN` appends the column's own definition to it, which is how a kind is read back (P3). */
  sql: string
  columns: LiveColumn[]
  indexes: { name: string; sql: string }[]
}
/** The live custom schema as plain data: what a reader produces from a binding, or from `wrangler d1 execute --remote --json` (D30). */
export interface LiveSchema {
  tables: Record<string, LiveTable>
  /** [[CORE555]] P6: the four extensible built-in tables, read beside the `__c` tables but kept apart so no plan mistakes one for a custom object (P5). Absent when the reader did not read them. */
  builtins?: Record<string, LiveTable>
}
export interface Refusal {
  /** A stable code: `kind_changed`, `target_changed`, `required_to_optional`, `optional_to_required`, `required_without_default`, `default_changed`, `unique_removed`, `column_cap`, `unique_violation`, `table_missing`, `removed_without_drop`, `drop_reference_field`, `drop_referenced`. */
  rule: string
  object: string
  field?: string
  message: string
  /** `unique_violation` only: the value that more than one live row holds, and those rows' ids. */
  value?: unknown
  ids?: string[]
}
/** A read the plan needs run before any DDL: it returns the groups of live rows a new unique index would refuse. */
export interface ViolationRead {
  object: string
  field: string
  sql: string
}
/** [[CORE1042]] D6: one live object or field a run deletes, with what it holds: an object its rows (soft-deleted included) and its association rows, a field its non-null values. Zero until `fillDropCounts` reads them. */
export interface DropEntry {
  object: string
  field?: string
  rows?: number
  associations?: number
  values?: number
}
/** A count the plan needs read before any write: `metric` of the `dropped` entry at `index`. */
export interface DropRead {
  index: number
  metric: 'rows' | 'associations' | 'values'
  sql: string
}
export interface ApplyPlan {
  statements: string[]
  created: string[]
  added: { object: string; field: string }[]
  indexed: { object: string; index: string }[]
  /** [[CORE947]] D5: a `(field, id)` index of a still-declared field that no longer says `indexed` (and is no reference): dropped after the creates. The column and its values stay. */
  unindexed: { object: string; index: string }[]
  /** [[CORE1042]] D4: the live `__c` tables and columns the file's `drop` names, in the order they go. Only what is live: a name that is not is nothing to do. */
  dropped: DropEntry[]
  refused: Refusal[]
  reads: ViolationRead[]
  /** The reads that give `dropped` its counts (D6). */
  dropReads: DropRead[]
}
export interface ApplyReport {
  created: string[]
  added: { object: string; field: string }[]
  indexed: { object: string; index: string }[]
  unindexed: { object: string; index: string }[]
  /** What the run deleted, with the counts read before the batch ran (D6). */
  dropped: DropEntry[]
  refused: Refusal[]
  /** How many DDL statements ran (0 when anything was refused). */
  statements: number
}

/** The SQL a reader runs (a remote reader runs the same text): the custom tables, then per table its columns and its indexes. */
export const LIVE_TABLES_SQL = `select name, sql from sqlite_master where type = 'table' and name like '%\\_\\_c' escape '\\' order by name`
/** [[CORE555]] P6: the extensible built-in tables, the same shape as the `__c` read. */
export const LIVE_BUILTINS_SQL = `select name, sql from sqlite_master where name in (${EXTENSIBLE_OBJECTS.map((t) => `'${t}'`).join(', ')}) and type = 'table' order by name`
export const LIVE_COLUMNS_SQL = `select name, type, "notnull", dflt_value from pragma_table_info(?)`
export const LIVE_INDEXES_SQL = `select name, sql from sqlite_master where type = 'index' and tbl_name = ? and sql is not null order by name`

/** A reader of rows: the one thing a snapshot needs from a database. The binds are positional (`?`); a transport with no binds (wrangler's `--command`) inlines them. */
export type RowReader = <T>(sql: string, ...binds: unknown[]) => Promise<T[]> | T[]

/** Builds the snapshot from any row reader (D30): the D1 binding's, or a `wrangler d1 execute --remote --json` call's. D1 refuses `pragma_table_info` in a join, so each table is read on its own. */
export async function liveSchemaFrom(rows: RowReader): Promise<LiveSchema> {
  const tables: Record<string, LiveTable> = {}
  const builtins: Record<string, LiveTable> = {}
  const read = async (t: { name: string; sql: string }): Promise<LiveTable> => {
    const columns = await rows<{ name: string; type: string; notnull: number; dflt_value: string | null }>(
      LIVE_COLUMNS_SQL,
      t.name,
    )
    return {
      sql: t.sql,
      columns: columns.map((c) => ({ name: c.name, type: c.type, notnull: c.notnull === 1, default: c.dflt_value })),
      indexes: await rows<{ name: string; sql: string }>(LIVE_INDEXES_SQL, t.name),
    }
  }
  for (const t of await rows<{ name: string; sql: string }>(LIVE_TABLES_SQL)) tables[t.name] = await read(t)
  for (const t of await rows<{ name: string; sql: string }>(LIVE_BUILTINS_SQL)) builtins[t.name] = await read(t)
  return { tables, builtins }
}

/** Reads the live custom schema from a D1 binding. */
export const readLiveSchema = (d1: D1Like): Promise<LiveSchema> =>
  liveSchemaFrom(
    async <T>(sql: string, ...binds: unknown[]) =>
      ((
        await d1
          .prepare(sql)
          .bind(...binds)
          .all()
      ).results ?? []) as T[],
  )

/** D6: runs the plan's count reads (before any write) and puts each number on its `dropped` entry. */
export async function fillDropCounts(
  plan: Pick<ApplyPlan, 'dropped' | 'dropReads'>,
  read: (sql: string) => Promise<{ n: unknown }[]> | { n: unknown }[],
): Promise<void> {
  for (const r of plan.dropReads) plan.dropped[r.index]![r.metric] = Number((await read(r.sql))[0]?.n ?? 0)
}

/** The refusals a violation read's groups make (D22): one per value that more than one live row holds. Shared by the binding's apply and a remote apply. */
export function violationRefusals(r: ViolationRead, groups: { value: unknown; ids: unknown }[]): Refusal[] {
  return groups.map((g) => {
    const ids = String(g.ids).split(',').sort()
    return {
      rule: 'unique_violation',
      object: r.object,
      field: r.field,
      value: g.value,
      ids,
      message: `${r.object}.${r.field} cannot be unique: ${JSON.stringify(g.value)} is held by ${ids.length} live rows (${ids.join(', ')})`,
    }
  })
}

/** The column definitions of a `CREATE TABLE` text, by column name: the text between the outer parentheses, split at top-level commas (quotes and nested parentheses respected). */
function columnDefinitions(createSql: string): Map<string, string> {
  const out = new Map<string, string>()
  const open = createSql.indexOf('(')
  if (open < 0) return out
  let depth = 0
  let quote: string | null = null
  let start = open + 1
  const push = (end: number) => {
    const def = createSql.slice(start, end).trim()
    const name = /^"((?:[^"]|"")*)"/.exec(def)?.[1]
    if (name !== undefined) out.set(name.replaceAll('""', '"'), def)
  }
  for (let i = open + 1; i < createSql.length; i++) {
    const c = createSql[i]!
    if (quote !== null) {
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')') {
      if (depth === 0) {
        push(i)
        break
      }
      depth--
    } else if (c === ',' && depth === 0) {
      push(i)
      start = i + 1
    }
  }
  return out
}

interface LiveField {
  kind: FieldKind
  target?: string
  required: boolean
  default: string | null
  unique: boolean
}
/**
 * The kind a column was created as, read from its definition text (P3): `createTableStatements` gives each kind its own mark, so kinds that share a storage type tell apart (a text has a length CHECK, a timestamp a strftime CHECK,
 * a boolean `IN (0, 1)`, a reference its REFERENCES clause; an enum is TEXT with none of them, an integer INTEGER with none). String literals (a default's text) are blanked first so they cannot pose as a mark.
 */
function liveKind(def: string): { kind: FieldKind; target?: string } {
  const bare = def.replace(/'(?:[^']|'')*'/g, "''")
  const ref = /\bREFERENCES\s+"((?:[^"]|"")*)"/.exec(bare)
  if (ref) return { kind: 'reference', target: ref[1]!.replaceAll('""', '"') }
  if (/\blength\(/.test(bare)) return { kind: 'text' }
  if (/strftime\(/.test(bare)) return { kind: 'timestamp' }
  if (/\bIN \(0, 1\)/.test(bare)) return { kind: 'boolean' }
  return /^"(?:[^"]|"")*"\s+INTEGER\b/i.test(bare) ? { kind: 'integer' } : { kind: 'enum' }
}

/** "a text", "an enum": the kind's article ([[CORE561]] 561.20). */
const article = (kind: string): string => (/^[aeiou]/.test(kind) ? 'an' : 'a')

function liveFields(key: string, table: LiveTable, include: (column: string) => boolean): Map<string, LiveField> {
  const defs = columnDefinitions(table.sql)
  const indexes = new Map(table.indexes.map((i) => [i.name, i.sql]))
  const out = new Map<string, LiveField>()
  for (const c of table.columns) {
    if (!include(c.name)) continue
    const { kind, target } = liveKind(defs.get(c.name) ?? `${ident(c.name)} ${c.type}`)
    out.set(c.name, {
      kind,
      ...(target !== undefined ? { target } : {}),
      required: c.notnull,
      default: c.default,
      unique: /^\s*CREATE\s+UNIQUE\b/i.test(indexes.get(`idx_${key}_${c.name}_unique`) ?? ''),
    })
  }
  return out
}

const INDEX_NAME = /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "((?:[^"]|"")*)"/

/** Rows a new unique index on `field` would refuse: groups of live rows holding one value. Existing column: its own values; a new column with a constant default: every live row holds the default. */
function violationRead(key: string, field: string, f: FieldDeclaration, isNew: boolean): ViolationRead {
  const t = ident(key)
  const sql = isNew
    ? `select ${literal(f.default!)} as value, group_concat(id) as ids from ${t} where deleted_at is null having count(*) > 1`
    : `select ${ident(field)} as value, group_concat(id) as ids from ${t} where deleted_at is null and ${ident(field)} is not null group by ${ident(field)} having count(*) > 1`
  return { object: key, field, sql }
}

/** The plan for a set of declarations against the live schema (D11, D31, D32, P2 to P5): pure, so a remote reader's snapshot feeds the same function. */
export function planApply(
  objects: Record<string, ObjectDeclaration>,
  live: LiveSchema,
  extend: ExtendDeclarations = {},
  drop: DropDeclarations = { objects: [], fields: {} },
): ApplyPlan {
  const creates: string[] = []
  const adds: string[] = []
  const builtinAdds: string[] = []
  const indexes: string[] = []
  const drops: string[] = []
  const plan: ApplyPlan = {
    statements: [],
    created: [],
    added: [],
    indexed: [],
    unindexed: [],
    dropped: [],
    refused: [],
    reads: [],
    dropReads: [],
  }
  const fieldDrops: string[] = []
  const refuse = (rule: string, object: string, field: string | undefined, message: string) =>
    plan.refused.push({ rule, object, ...(field !== undefined ? { field } : {}), message })

  for (const [key, decl] of Object.entries(objects)) {
    const table = live.tables[key]
    if (table === undefined) {
      creates.push(...createTableStatements(key, decl))
      plan.created.push(key)
      continue
    }
    const fields = liveFields(key, table, (c) => !BOOKKEEPING.includes(c))
    let added = 0
    // [[CORE318]] D13: a table made before the bag existed gets the column, in the same plan and batch as the rest of the DDL; a table that has it plans nothing.
    if (!table.columns.some((c) => c.name === 'additional_props')) {
      adds.push(`ALTER TABLE ${ident(key)} ADD COLUMN ${bagColumnDefinition(key)}`)
      plan.added.push({ object: key, field: 'additional_props' })
      added++
    }
    for (const [name, f] of Object.entries(decl.fields)) {
      const lf = fields.get(name)
      const at = `${key}.${name}`
      if (lf === undefined) {
        if (f.required === true && f.default === undefined) {
          refuse(
            'required_without_default',
            key,
            name,
            `${at} is a new required field with no default: existing rows would have no value`,
          )
          continue
        }
        adds.push(`ALTER TABLE ${ident(key)} ADD COLUMN ${columnDefinition(key, name, f)}`)
        plan.added.push({ object: key, field: name })
        added++
        if (f.unique === true && f.default !== undefined) plan.reads.push(violationRead(key, name, f, true))
        continue
      }
      if (lf.kind !== f.kind) {
        refuse(
          'kind_changed',
          key,
          name,
          `${at} is ${article(lf.kind)} ${lf.kind} field and the file declares ${f.kind}: a kind never changes`,
        )
        continue
      }
      if (f.kind === 'reference' && lf.target !== f.target) {
        refuse(
          'target_changed',
          key,
          name,
          `${at} references ${lf.target} and the file declares ${f.target}: a target never changes`,
        )
        continue
      }
      if (lf.required && f.required !== true)
        refuse('required_to_optional', key, name, `${at} is required and the file declares it optional`)
      if (!lf.required && f.required === true)
        refuse('optional_to_required', key, name, `${at} is optional and the file declares it required`)
      const want = f.default === undefined ? null : literal(f.default)
      if (lf.default !== want)
        refuse(
          'default_changed',
          key,
          name,
          `${at} has default ${lf.default ?? 'none'} and the file declares ${want ?? 'none'}: a default cannot be changed in place`,
        )
      if (lf.unique && f.unique !== true)
        refuse(
          'unique_removed',
          key,
          name,
          `${at} is unique and the file declares it not: the live index would still refuse what the file allows`,
        )
      if (!lf.unique && f.unique === true) plan.reads.push(violationRead(key, name, f, false))
    }
    for (const [name, lf] of fields)
      if (decl.fields[name] === undefined)
        planFieldRemoval(key, name, lf, drop.fields[key]?.includes(name) === true, plan, fieldDrops, refuse)
    // A column a drop deletes still counts: the drops run after the adds, and SQLite refuses the add that passes the cap.
    if (table.columns.length + added > COLUMN_LIMIT)
      refuse(
        'column_cap',
        key,
        undefined,
        `${key} would have ${table.columns.length + added} columns, over D1's ${COLUMN_LIMIT} (a column a drop deletes counts until the drop has run: drop first, add in a later deploy)`,
      )
    const have = new Set(table.indexes.map((i) => i.name))
    for (const s of createTableStatements(key, decl).slice(1)) {
      const name = INDEX_NAME.exec(s)?.[1]?.replaceAll('""', '"')
      if (name !== undefined && !have.has(name)) {
        indexes.push(s)
        plan.indexed.push({ object: key, index: name })
      }
    }
    planDrops(key, Object.entries(decl.fields), have, plan, drops)
  }
  const tableDrops = planTableDrops(objects, extend, live, drop, plan, refuse)
  planBuiltins(live, extend, drop, plan, builtinAdds, indexes, drops, fieldDrops, refuse)
  plan.statements = [...creates, ...adds, ...builtinAdds, ...indexes, ...drops, ...fieldDrops, ...tableDrops]
  return plan
}

type Refuse = (rule: string, object: string, field: string | undefined, message: string) => void

/** [[CORE1042]] D6: a count read (`where` is a condition on the one table). */
const countSql = (table: string, where?: string): string =>
  `select count(*) as n from ${table}${where === undefined ? '' : ` where ${where}`}`
/** The condition that picks every association row an object is on, on either side (tag links included: a tag link is an association row). */
const associationsOf = (key: string): string => `"a_type" = ${literal(key)} OR "b_type" = ${literal(key)}`

/** The index names a field's drop takes with it ([[CORE1042]] D4): its `(field, id)` index and its unique one; `ADD COLUMN` and `DROP COLUMN` both refuse a column that an index still names. */
const fieldIndexNames = (key: string, name: string): string[] => [idIndexName(key, name), `idx_${key}_${name}_unique`]

/**
 * [[CORE1042]] D2, D4, D5: a live column the file does not declare. Not named under `drop` it is `removed_without_drop`; named, it is dropped (its indexes, then the column) unless it is a reference
 * (`drop_reference_field`: SQLite will not drop a column that carries `REFERENCES`).
 */
function planFieldRemoval(
  key: string,
  name: string,
  lf: LiveField,
  named: boolean,
  plan: ApplyPlan,
  fieldDrops: string[],
  refuse: Refuse,
): void {
  const at = `${key}.${name}`
  if (!named) {
    refuse(
      'removed_without_drop',
      key,
      name,
      `${at} is live and the file neither declares nor drops it: declare it again to keep it, or list it under drop to delete it and its data`,
    )
    return
  }
  if (lf.kind === 'reference') {
    refuse('drop_reference_field', key, name, `${at} is a reference field and cannot be dropped: it must stay declared`)
    return
  }
  for (const index of fieldIndexNames(key, name)) fieldDrops.push(`DROP INDEX IF EXISTS ${ident(index)}`)
  fieldDrops.push(`ALTER TABLE ${ident(key)} DROP COLUMN ${ident(name)}`)
  plan.dropped.push({ object: key, field: name })
  plan.dropReads.push({
    index: plan.dropped.length - 1,
    metric: 'values',
    sql: countSql(ident(key), `${ident(name)} is not null`),
  })
}

/**
 * [[CORE1042]] D2, D4, D5: the live `__c` tables the file does not declare. Not named under `drop.objects`: `removed_without_drop`. Named: the object's association rows go (whichever side it is on, tag links included: a tag link is an
 * association row), then the table, referencing tables before referenced ones, and a table that a kept field references is `drop_referenced`. Returns the statements.
 */
function planTableDrops(
  objects: Record<string, ObjectDeclaration>,
  extend: ExtendDeclarations,
  live: LiveSchema,
  drop: DropDeclarations,
  plan: ApplyPlan,
  refuse: Refuse,
): string[] {
  const going: string[] = []
  for (const key of Object.keys(live.tables)) {
    if (objects[key] !== undefined) continue
    if (!drop.objects.includes(key)) {
      refuse(
        'removed_without_drop',
        key,
        undefined,
        `${key} is live and the file neither declares nor drops it: declare it again to keep it, or list it under drop to delete it and its data`,
      )
      continue
    }
    going.push(key)
  }
  if (going.length === 0) return []
  // D5: a field that stays and references a table that goes. Declared fields (define, extend) and live ones (an undeclared field is refused or dropped on its own, and a dropped reference is `drop_reference_field`).
  const seen = new Set<string>()
  const referenced = (object: string, field: string, target: string | undefined) => {
    if (target === undefined || !going.includes(target) || seen.has(`${object}.${field}`)) return
    seen.add(`${object}.${field}`)
    refuse(
      'drop_referenced',
      object,
      field,
      (EXTENSIBLE_OBJECTS as readonly string[]).includes(object)
        ? `${object}.${field} references ${target}, which the file drops: a reference field can be neither dropped nor retargeted, so ${target} cannot be dropped while it stays; keep ${target}`
        : `${object}.${field} references ${target}, which the file drops: a reference field can be neither dropped nor retargeted; drop ${object} in the same run (its reference goes with it), or keep ${target}`,
    )
  }
  for (const [key, decl] of Object.entries(objects))
    for (const [name, f] of Object.entries(decl.fields)) if (f.kind === 'reference') referenced(key, name, f.target)
  for (const [key, declared] of Object.entries(extend))
    for (const [name, f] of Object.entries(declared)) if (f.kind === 'reference') referenced(key, name, f.target)
  for (const [key, table] of Object.entries(live.tables)) {
    if (going.includes(key)) continue
    for (const [name, lf] of liveFields(key, table, (c) => !BOOKKEEPING.includes(c)))
      if (lf.kind === 'reference' && !(drop.fields[key] ?? []).includes(name)) referenced(key, name, lf.target)
  }
  for (const [key, table] of Object.entries(live.builtins ?? {}))
    for (const [name, lf] of liveFields(key, table, (c) => c.endsWith('__c')))
      if (lf.kind === 'reference' && !(drop.fields[key] ?? []).includes(name)) referenced(key, name, lf.target)
  // Referencing before referenced: a table goes once no table still to go points at it (a cycle falls back to name order).
  const targets = new Map(
    going.map((k) => [
      k,
      new Set(
        [...liveFields(k, live.tables[k]!, (c) => !BOOKKEEPING.includes(c)).values()].flatMap((f) =>
          f.kind === 'reference' && f.target !== k ? [f.target!] : [],
        ),
      ),
    ]),
  )
  const ordered: string[] = []
  for (let rest = [...going].sort(); rest.length > 0; ) {
    const next = rest.find((k) => !rest.some((o) => o !== k && targets.get(o)!.has(k))) ?? rest[0]!
    ordered.push(next)
    rest = rest.filter((k) => k !== next)
  }
  for (const key of ordered) {
    plan.dropped.push({ object: key })
    const index = plan.dropped.length - 1
    plan.dropReads.push(
      { index, metric: 'rows', sql: countSql(ident(key)) },
      { index, metric: 'associations', sql: countSql('"associations"', associationsOf(key)) },
    )
  }
  return [
    ...ordered.map((k) => `DELETE FROM "associations" WHERE ${associationsOf(k)}`),
    ...ordered.map((k) => `DROP TABLE ${ident(k)}`),
  ]
}

/**
 * [[CORE947]] D5: the `(field, id)` index of a field the file still declares, that is neither a reference nor `indexed`, and that exists live is dropped (`DROP INDEX IF EXISTS`), after the creates. The set comes from the live
 * index list and the declared fields, never from a name pattern: an undeclared field is refused or dropped together with its indexes ([[CORE1042]]), a reference keeps its one, a unique field keeps its `_unique` index, and no core index of a built-in is named here.
 */
function planDrops(
  key: string,
  declared: [string, FieldDeclaration][],
  have: Set<string>,
  plan: ApplyPlan,
  drops: string[],
): void {
  for (const [name, f] of declared) {
    const index = idIndexName(key, name)
    if (hasIdIndex(f) || !have.has(index)) continue
    drops.push(`DROP INDEX IF EXISTS ${ident(index)}`)
    plan.unindexed.push({ object: key, index })
  }
}

/**
 * [[CORE555]] P3 to P5: the extension fields of the four built-in tables against their live columns. The only DDL is `ADD COLUMN` of a `__c` column, `CREATE INDEX` on such columns and, for a column the file's `drop` names, `DROP INDEX` and `DROP COLUMN`; the tables themselves are never created or dropped,
 * and a `__c` column with no declaration is refused unless dropped (`removed_without_drop`, [[CORE1042]]). What the live column shows is what can be compared: a required field with no default is nullable there, so toggling `required` on it plans nothing (P4).
 */
function planBuiltins(
  live: LiveSchema,
  extend: ExtendDeclarations,
  drop: DropDeclarations,
  plan: ApplyPlan,
  adds: string[],
  indexes: string[],
  drops: string[],
  fieldDrops: string[],
  refuse: Refuse,
): void {
  for (const key of EXTENSIBLE_OBJECTS) {
    const declared = extend[key] ?? {}
    const table = live.builtins?.[key]
    if (table === undefined) {
      if (Object.keys(declared).length > 0)
        refuse(
          'table_missing',
          key,
          undefined,
          `${key} is not in the live schema snapshot: nothing can be planned for it`,
        )
      continue
    }
    const fields = liveFields(key, table, (c) => c.endsWith('__c'))
    let added = 0
    for (const [name, f] of Object.entries(declared)) {
      const lf = fields.get(name)
      const at = `${key}.${name}`
      if (lf === undefined) {
        adds.push(`ALTER TABLE ${ident(key)} ADD COLUMN ${extensionColumnDefinition(key, name, f)}`)
        plan.added.push({ object: key, field: name })
        added++
        if (f.unique === true && f.default !== undefined) plan.reads.push(violationRead(key, name, f, true))
        continue
      }
      if (lf.kind !== f.kind) {
        refuse(
          'kind_changed',
          key,
          name,
          `${at} is ${article(lf.kind)} ${lf.kind} field and the file declares ${f.kind}: a kind never changes`,
        )
        continue
      }
      if (f.kind === 'reference' && lf.target !== f.target) {
        refuse(
          'target_changed',
          key,
          name,
          `${at} references ${lf.target} and the file declares ${f.target}: a target never changes`,
        )
        continue
      }
      const wantNotNull = f.required === true && f.default !== undefined
      if (lf.required && !wantNotNull)
        refuse(
          'required_to_optional',
          key,
          name,
          `${at} is NOT NULL and the file declares it without a required default`,
        )
      if (!lf.required && wantNotNull)
        refuse(
          'optional_to_required',
          key,
          name,
          `${at} is nullable and the file declares it required with a default: a column cannot be tightened in place`,
        )
      const want = f.default === undefined ? null : literal(f.default)
      if (lf.default !== want)
        refuse(
          'default_changed',
          key,
          name,
          `${at} has default ${lf.default ?? 'none'} and the file declares ${want ?? 'none'}: a default cannot be changed in place`,
        )
      if (lf.unique && f.unique !== true)
        refuse(
          'unique_removed',
          key,
          name,
          `${at} is unique and the file declares it not: the live index would still refuse what the file allows`,
        )
      if (!lf.unique && f.unique === true) plan.reads.push(violationRead(key, name, f, false))
    }
    for (const [name, lf] of fields)
      if (declared[name] === undefined)
        planFieldRemoval(key, name, lf, drop.fields[key]?.includes(name) === true, plan, fieldDrops, refuse)
    if (table.columns.length + added > COLUMN_LIMIT)
      refuse(
        'column_cap',
        key,
        undefined,
        `${key} would have ${table.columns.length + added} columns, over D1's ${COLUMN_LIMIT} (core columns count; a column a drop deletes counts until the drop has run)`,
      )
    const have = new Set(table.indexes.map((i) => i.name))
    for (const [name, f] of Object.entries(declared))
      for (const s of fieldIndexStatements(key, name, f)) {
        const index = INDEX_NAME.exec(s)![1]!.replaceAll('""', '"')
        if (!have.has(index)) {
          indexes.push(s)
          plan.indexed.push({ object: key, index })
        }
      }
    planDrops(key, Object.entries(declared), have, plan, drops)
  }
}

/** Reads the live schema, plans, runs the violation reads, and (only when nothing is refused) runs the DDL as one batch. */
export async function applySchemaFile(
  d1: D1Like,
  objects: Record<string, ObjectDeclaration>,
  extend: ExtendDeclarations = {},
  drop?: DropDeclarations,
): Promise<ApplyReport> {
  const plan = planApply(objects, await readLiveSchema(d1), extend, drop)
  const refused = [...plan.refused]
  for (const r of plan.reads)
    refused.push(
      ...violationRefusals(r, ((await d1.prepare(r.sql).all()).results ?? []) as { value: unknown; ids: unknown }[]),
    )
  if (refused.length > 0)
    return { created: [], added: [], indexed: [], unindexed: [], dropped: [], refused, statements: 0 }
  // D6: the counts are read before the batch, so they are what the batch deletes.
  await fillDropCounts(plan, async (sql) => ((await d1.prepare(sql).all()).results ?? []) as { n: unknown }[])
  if (plan.statements.length > 0) await d1.batch(plan.statements.map((s) => d1.prepare(s)))
  return {
    created: plan.created,
    added: plan.added,
    indexed: plan.indexed,
    unindexed: plan.unindexed,
    dropped: plan.dropped,
    refused: [],
    statements: plan.statements.length,
  }
}
