// Test-only: the populated-upgrade harness ([[CORE135]] D22). It builds a Miniflare D1 database (workerd, foreign keys enforced, as on a remote one)
// at a prefix of a migration chain, seeds it, applies one step and proves that nothing earlier was lost:
//   - every earlier row is there with every earlier column unchanged (rows may be added);
//   - every new column of an earlier table holds the backfill the caller states, on every earlier row;
//   - `PRAGMA foreign_key_check` is empty and `PRAGMA quick_check` is `ok` (D1 does not authorise `integrity_check`);
//   - the migrated catalogue has no problem under any convention but the order rules, which bind genesis only (D21).
// The seed must fill every table the step touches and every table that references one (read from the catalogue), or the harness refuses before the
// step. A migration cycle calls `proveUpgrade` with the previous prefix, its own file as the step, and a seed of its own.
import type { D1Like } from '../binding.js'
import { checkConventions, exemptionsAt, readCatalogue, type Catalogue } from './conventions.js'
import { CONTROL_MIGRATIONS_DIR, MIGRATIONS_DIR, buildMigrationPrefix, openLocalD1, splitStatements } from './index.js'

type Row = Record<string, unknown>

export interface UpgradeOptions {
  /** Which chain the database is built from; `crm` by default. */
  readonly database?: 'crm' | 'control'
  /** The last file of the chain's prefix, e.g. `0001_genesis.sql`. */
  readonly through: string
  /** SQL rows at that prefix, applied as one batch. */
  readonly seed: string
  /** The one step under proof: its text is split and batched as the kit applies a migration file. */
  readonly step: { readonly name: string; readonly sql: string }
  /** Every table of the prefix the step changes, in schema or in rows. */
  readonly touches: readonly string[]
  /** table -> new column -> the value it must hold on an earlier row, from that row as it was. */
  readonly backfill?: Record<string, Record<string, (row: Row) => unknown>>
  /**
   * Tables of the prefix the step removes (a fold into a new table, [[CHN1013]]): each must be gone after the step, and the seed must fill it. Their rows
   * are not compared; the caller proves where they went. Not named in `touches`.
   */
  readonly drops?: readonly string[]
  /** Tables the seed may leave empty although they are touched or reference a touched one. */
  readonly allowEmpty?: readonly string[]
}

export interface UpgradeReport {
  /** `PRAGMA foreign_keys` of the harness database. */
  readonly foreignKeys: number
  /** The tables of the prefix that reference a touched table, sorted. */
  readonly referencing: readonly string[]
  /** table -> earlier rows compared. */
  readonly compared: Record<string, number>
}

export class UpgradeProofError extends Error {
  constructor(
    readonly step: string,
    readonly problems: readonly string[],
  ) {
    super(`upgrade proof of ${step}: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`)
    this.name = 'UpgradeProofError'
  }
}

/** A table's rows and the shape they were read with. */
interface TableState {
  readonly columns: readonly string[]
  /** The columns that identify a row across the step; empty means rows are matched by their whole earlier values. */
  readonly key: readonly string[]
  readonly rows: readonly Row[]
  /** The SQL of the table, its indexes and its triggers. */
  readonly schema: string
  readonly virtual: boolean
}

const ROWID = '__rowid__'
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`
const rowsOf = async (d1: D1Like, sql: string) => ((await d1.prepare(sql).all()).results ?? []) as Row[]
const show = (value: unknown) => JSON.stringify(value)
const pick = (row: Row, columns: readonly string[]) => Object.fromEntries(columns.map((c) => [c, row[c]]))

/**
 * Every table's rows. A search (FTS5) table is read through its own name with its rowid, which `search_keys` points at; its shadow tables are
 * storage of the same content and are left out, as is wrangler's tracker.
 */
async function snapshot(d1: D1Like, catalogue: Catalogue): Promise<Map<string, TableState>> {
  const isVirtual = (sql: string) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql)
  const virtualNames = catalogue.tables.filter((t) => isVirtual(t.sql)).map((t) => t.name)
  const out = new Map<string, TableState>()
  for (const t of catalogue.tables) {
    if (t.name === 'd1_migrations' || virtualNames.some((v) => t.name.startsWith(`${v}_`))) continue
    const virtual = isVirtual(t.sql)
    const columns = t.columns.filter((c) => !c.hidden).map((c) => c.name)
    const key = virtual
      ? [ROWID]
      : t.columns
          .filter((c) => (c.pk ?? 0) > 0)
          .sort((a, b) => a.pk! - b.pk!)
          .map((c) => c.name)
    const rows = await rowsOf(d1, `SELECT ${virtual ? `rowid AS ${ROWID}, ` : ''}* FROM ${quoted(t.name)}`)
    const owned = [...catalogue.indexes, ...catalogue.triggers].filter((o) => o.tbl_name === t.name)
    const schema = [t.sql, ...owned.map((o) => o.sql ?? '').sort()].join('\n')
    out.set(t.name, { columns, key, rows, schema, virtual })
  }
  return out
}

/** What `after` lost or changed of the earlier rows of one table, and whether it holds rows `before` did not. */
function compareTable(
  table: string,
  before: TableState,
  after: TableState,
  backfill: Record<string, (row: Row) => unknown>,
): { problems: string[]; added: number } {
  const problems: string[] = []
  const gone = before.columns.filter((c) => !after.columns.includes(c))
  for (const c of gone) problems.push(`${table}.${c}: the column is gone`)
  const kept = before.columns.filter((c) => after.columns.includes(c))
  const added = after.columns.filter((c) => !before.columns.includes(c))
  for (const c of added)
    if (!(c in backfill)) problems.push(`${table}.${c}: a new column, and the caller states no backfill for it`)

  // Match each earlier row with one later row: by its key, or (no key) by all of its kept values.
  const matchOn = before.key.length > 0 && before.key.every((c) => c === ROWID || kept.includes(c)) ? before.key : kept
  const later = new Map<string, Row[]>()
  for (const row of after.rows) {
    const k = show(pick(row, matchOn))
    later.set(k, [...(later.get(k) ?? []), row])
  }
  const lost: Row[] = []
  const pairs: { was: Row; is: Row }[] = []
  for (const was of before.rows) {
    const is = later.get(show(pick(was, matchOn)))?.shift()
    if (is) pairs.push({ was, is })
    else lost.push(was)
  }
  const keyOf = (row: Row) => show(pick(row, matchOn))
  if (lost.length > 0)
    problems.push(`${table}: ${lost.length} of ${before.rows.length} earlier rows are gone (first: ${keyOf(lost[0]!)})`)

  for (const c of kept) {
    const changed = pairs.filter((p) => show(p.was[c]) !== show(p.is[c]))
    const first = changed[0]
    if (first)
      problems.push(
        `${table}.${c}: changed on ${changed.length} of ${before.rows.length} earlier rows (first: ${keyOf(first.was)}, was ${show(first.was[c])}, is ${show(first.is[c])})`,
      )
  }
  for (const c of added) {
    const stated = backfill[c]
    if (!stated) continue
    const differs = pairs.filter((p) => show(p.is[c]) !== show(stated(p.was)))
    const first = differs[0]
    if (first)
      problems.push(
        `${table}.${c}: the backfill differs from the stated one on ${differs.length} of ${before.rows.length} earlier rows (first: ${keyOf(first.was)}, is ${show(first.is[c])}, stated ${show(stated(first.was))})`,
      )
  }
  return { problems, added: after.rows.length - pairs.length }
}

/**
 * Proves one step over a populated database. Resolves with what was compared; rejects with an `UpgradeProofError` listing every problem, before the
 * step when the seed does not cover it.
 */
export async function proveUpgrade(options: UpgradeOptions): Promise<UpgradeReport> {
  const { database = 'crm', through, seed, step, touches, backfill = {}, allowEmpty = [], drops = [] } = options
  const fail = (problems: readonly string[]) => new UpgradeProofError(step.name, problems)
  const local = await openLocalD1(['DB'], { migrate: false })
  try {
    const d1 = local.bindings.DB!
    await buildMigrationPrefix(d1, database === 'crm' ? MIGRATIONS_DIR : CONTROL_MIGRATIONS_DIR, through)
    const apply = (text: string) => d1.batch(splitStatements(text).map((s) => d1.prepare(s)))
    await apply(seed)

    const catalogue = await readCatalogue(d1)
    const before = await snapshot(d1, catalogue)
    const unknown = [...touches, ...drops].filter((t) => !before.has(t))
    if (unknown.length > 0)
      throw fail(unknown.map((t) => `${t}: touches names a table the database does not have before the step`))
    const referencing = catalogue.tables
      .filter((t) => t.foreignKeys.some((f) => touches.includes(f.table)))
      .map((t) => t.name)
      .sort()
    const empty = [...new Set([...touches, ...drops, ...referencing])].filter(
      (t) => before.get(t)!.rows.length === 0 && !allowEmpty.includes(t),
    )
    if (empty.length > 0)
      throw fail(
        empty.map(
          (t) =>
            `${t}: the seed leaves it empty, and ${touches.includes(t) || drops.includes(t) ? 'the step touches it' : 'it references a touched table'} (name it in allowEmpty to accept that)`,
        ),
      )
    const foreignKeys = Number((await rowsOf(d1, 'PRAGMA foreign_keys'))[0]!.foreign_keys)

    try {
      await apply(step.sql)
    } catch (err) {
      throw fail([`the step failed: ${(err as Error).message}`])
    }

    const migrated = await readCatalogue(d1)
    const after = await snapshot(d1, migrated)
    const problems: string[] = []
    for (const [table, was] of before) {
      const is = after.get(table)
      if (drops.includes(table)) {
        if (is) problems.push(`${table}: the step should drop it, and it is still there`)
        continue
      }
      if (!is) {
        problems.push(`${table}: the table is gone, with ${was.rows.length} earlier rows`)
        continue
      }
      const compared = compareTable(table, was, is, backfill[table] ?? {})
      problems.push(...compared.problems)
      // A search table is derived from its base table by triggers, so only base tables have to be named.
      if (touches.includes(table) || was.virtual) continue
      if (was.schema !== is.schema) problems.push(`${table}: the step changed its schema, but touches does not name it`)
      if (compared.added > 0) problems.push(`${table}: the step added rows, but touches does not name it`)
    }
    for (const [table, columns] of Object.entries(backfill))
      for (const column of Object.keys(columns))
        if (
          !after.get(table)?.columns.includes(column) ||
          !before.has(table) ||
          before.get(table)!.columns.includes(column)
        )
          problems.push(`${table}.${column}: a backfill is stated, but the step adds no such column`)

    for (const v of await rowsOf(d1, 'PRAGMA foreign_key_check')) problems.push(`foreign_key_check: ${show(v)}`)
    for (const r of await rowsOf(d1, 'PRAGMA quick_check'))
      if (r.quick_check !== 'ok') problems.push(`quick_check: ${String(r.quick_check)}`)
    for (const p of checkConventions(migrated, exemptionsAt(migrated), database))
      problems.push(`catalogue: ${p.rule} ${p.object}: ${p.message}`)

    if (problems.length > 0) throw fail(problems)
    return {
      foreignKeys,
      referencing,
      compared: Object.fromEntries([...before].map(([table, state]) => [table, state.rows.length])),
    }
  } finally {
    await local.dispose()
  }
}
