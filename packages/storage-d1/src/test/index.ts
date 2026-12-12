// Test-only: disposable local D1 bindings over Miniflare (workerd). Nothing here can reach a remote database:
// bindings are created in-process, in memory, with a throwaway id, and disposed in `finally`.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Miniflare } from 'miniflare'
import type { D1Like } from '../binding.js'
import { CRM_REFERENCE_TABLES } from './reference-tables.js'
import { createRequestTransport, harnessScript, registerTransport, resolveTransport } from './request-transport.js'

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url))
/** The control-plane database's own compiled migrations ([[CORE259]] D4): a separate directory and a separate `d1_migrations` tracker. */
export const CONTROL_MIGRATIONS_DIR = fileURLToPath(new URL('../../control-migrations', import.meta.url))

/**
 * Splits a migration file into statements: a `;` at a line end is a boundary, except inside a `CREATE TRIGGER ... BEGIN ...
 * END;` block, which ends at the line that closes it with `END;` (CORE25 P14: 0004's append-only triggers are multi-line).
 */
export function splitStatements(sqlText: string): string[] {
  const out: string[] = []
  let current: string[] = []
  const flush = () => {
    const text = current.join('\n').trim().replace(/;$/, '').trim()
    if (text.length > 0) out.push(text)
    current = []
  }
  for (const line of sqlText.split('\n')) {
    if (line.trim().startsWith('--')) continue
    current.push(line)
    const inTrigger = /^\s*CREATE\s+TRIGGER\b/i.test(current.join('\n').trimStart())
    const trimmed = line.trimEnd()
    if (inTrigger ? /\bEND\s*;$/i.test(trimmed) : trimmed.endsWith(';')) flush()
  }
  flush()
  return out
}

/** The tables and indexes of that name in `d1`: `[]` where the database has none ([[CORE763]] P1: a CRM database has no `connection_credentials`). */
export async function namedInSchema(d1: D1Like, name: string): Promise<string[]> {
  const { results } = await d1.prepare('select name from sqlite_master where name = ?').bind(name).all()
  return ((results ?? []) as { name: string }[]).map((r) => r.name)
}

/** The `NNNN_*.sql` files of a chain, in order. */
function migrationFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
}

async function applyFiles(d1: D1Like, dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const statements = splitStatements(readFileSync(join(dir, file), 'utf-8'))
    if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
  }
}

/** Applies every `NNNN_*.sql` file, in order, the way `wrangler d1 migrations apply` would. */
export async function applyMigrations(d1: D1Like, dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = migrationFiles(dir)
  await applyFiles(d1, dir, files)
  return files
}

/** Builds a database at a prefix of a chain: applies the files up to and including `through` and records them in the tracker, as wrangler would. */
export async function buildMigrationPrefix(d1: D1Like, dir: string, through: string): Promise<string[]> {
  const all = migrationFiles(dir)
  const last = all.indexOf(through)
  if (last < 0) throw new Error(`${through} is not a migration of ${dir}`)
  const files = all.slice(0, last + 1)
  await applyFiles(d1, dir, files)
  await createMigrationTracker(d1)
  await recordMigrations(d1, files)
  return files
}

/** Applies the control-plane directory the way `wrangler d1 migrations apply` would, tracker included (the Worker gates a control database on its tracker). */
export async function applyControlMigrations(d1: D1Like): Promise<string[]> {
  const files = await applyMigrations(d1, CONTROL_MIGRATIONS_DIR)
  await createMigrationTracker(d1)
  await recordMigrations(d1, files)
  return files
}

export interface LocalD1 {
  /** One binding per name; each is its own database (never two tenants in one D1). */
  readonly bindings: Readonly<Record<string, D1Like>>
  dispose(): Promise<void>
}

/** Starts local D1 databases `names`, migrated, and hands them to `fn`; always disposed. */
export async function withLocalD1<T>(
  names: readonly string[],
  fn: (local: LocalD1) => Promise<T>,
  opts: { migrate?: boolean; control?: readonly string[] } = {},
): Promise<T> {
  const local = await openLocalD1(names, opts)
  try {
    return await fn(local)
  } finally {
    await local.dispose()
  }
}

/** Like `withLocalD1` for a suite that keeps the bindings across tests: the caller must `dispose()`. */
export async function openLocalD1(
  names: readonly string[],
  opts: {
    migrate?: boolean /** Names that are control-plane databases ([[CORE259]]): migrated from `control-migrations/` and tracked in their own `d1_migrations`. */
    control?: readonly string[]
    /** OPS340 D9: how a statement reaches D1. An explicit value wins over `VIBASE_TEST_D1_TRANSPORT`; unset means the variable, then `request`. */
    transport?: 'binding' | 'request'
  } = {},
): Promise<LocalD1> {
  const kind = resolveTransport(opts.transport)
  const mf = new Miniflare({
    // OPS223 D6: an OS-assigned port, stated so a Miniflare upgrade that changes its default cannot reintroduce a fixed one (files run in parallel).
    port: 0,
    modules: true,
    // OPS340: the harness Worker; with `binding` it is never called.
    script: harnessScript(),
    d1Databases: Object.fromEntries(names.map((n) => [n, `local-${n}-${crypto.randomUUID()}`])),
  })
  try {
    const request = kind === 'request' ? createRequestTransport(await mf.ready, names) : undefined
    const bindings: Record<string, D1Like> = {}
    try {
      for (const name of names) {
        const d1 = request ? request.bindings[name]! : ((await mf.getD1Database(name)) as unknown as D1Like)
        if (opts.migrate !== false) {
          if (opts.control?.includes(name)) await applyControlMigrations(d1)
          else await applyMigrations(d1)
        }
        bindings[name] = d1
      }
    } catch (err) {
      await request?.close()
      throw err
    }
    const local: LocalD1 = {
      bindings,
      dispose: async () => {
        await request?.close()
        await mf.dispose()
      },
    }
    registerTransport(local, kind, request)
    return local
  } catch (err) {
    await mf.dispose()
    throw err
  }
}

/** Empties every table the migrations created (children first) and keeps the schema, `d1_migrations` and the rows of the `CRM_REFERENCE_TABLES`. */
export async function clearD1(d1: D1Like): Promise<void> {
  const { results } = await d1
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .all()
  const rows = (results ?? []) as { name: string; sql: string | null }[]
  const tables = new Set(rows.map((r) => r.name))
  // FTS5 virtual tables (CORE194) are emptied through their own name; their shadow tables (`<virtual>_data`, `_idx`, ...) may not be modified.
  const virtual = rows.filter((r) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(r.sql ?? '')).map((r) => r.name)
  for (const t of [...tables]) if (virtual.some((v) => t.startsWith(`${v}_`))) tables.delete(t)
  // The webhook tables and `api_keys` are in this list for the CONTROL database, which this helper also empties (the CRM has none since 0020, [[CORE329]]); an absent table is skipped below.
  const order = [
    'webhook_deliveries',
    'webhook_dispatch_state',
    'webhook_secrets',
    'webhook_subscriptions',
    'action_executions',
    'action_requests',
    'events',
    // the calendar tables: the children first; they name identities and connections ([[CORE980]])
    'calendar_event_attendees',
    'calendar_event_sources',
    'calendar_events',
    // forms: the child tables first; the form itself (its id is an agents row) follows the two source tables, which name it ([[CHN424]], [[CHN421]])
    'form_allowed_origins',
    'interaction_participants',
    'message_attachments',
    'message_sources',
    'thread_sources',
    'forms',
    // the erasure tables: the children of `erasures` first ([[CORE875]])
    'erasure_objects',
    'erasures',
    // the purge tables name connections: objects first ([[CHN858]])
    'connection_purge_objects',
    'connection_purges',
    'connection_watches',
    'connection_sync_state',
    'connection_sync_cursors',
    'calendar_sync_state',
    'connections',
    'interactions',
    'associations',
    'tags',
    'deals',
    'pipeline_stages',
    'pipelines',
    'notes',
    'messages',
    'files',
    'threads',
    'identities',
    'contacts',
    'companies',
    'tasks',
    'api_keys',
    'agents',
    'memberships',
    'users',
    'principals',
    'organizations',
    'deployment',
  ]
  // wrangler's own tracker is migration state, not data ([[CORE61]] D10): emptying it would flip a gated database to `behind`.
  tables.delete('d1_migrations')
  // The reference rows are data every identity, message and connection insert needs ([[CORE721]] D13, [[CORE773]] D11).
  for (const reference of CRM_REFERENCE_TABLES) tables.delete(reference)
  const known = order.filter((t) => tables.has(t))
  const rest = [...tables].filter((t) => !order.includes(t))
  // Virtual (search) tables go last: an identity or contact delete fires triggers that touch `contacts_search`, so emptying it first would leave rows behind.
  const virtualLast = [
    ...rest.filter((t) => !virtual.includes(t) && t !== 'search_keys'),
    ...known,
    // `search_keys` after the source tables, whose delete triggers remove their keys; the virtual tables after it.
    ...rest.filter((t) => t === 'search_keys'),
    ...rest.filter((t) => virtual.includes(t)),
  ]
  const statements = virtualLast.map((t) => d1.prepare(`DELETE FROM "${t}"`))
  // An append-only table refuses DELETE by trigger (`control_audit`, [[CORE245]] P5). A test helper that empties between tests drops exactly those `BEFORE DELETE` triggers and recreates them from their
  // own stored SQL, all in the one batch (atomic: a failure leaves the triggers in place), so the schema afterwards is byte-for-byte the one the migrations made.
  const guards = ((
    await d1
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '% BEFORE DELETE ON %'")
      .all()
  ).results ?? []) as { name: string; sql: string }[]
  if (statements.length > 0)
    await d1.batch([
      ...guards.map((g) => d1.prepare(`DROP TRIGGER "${g.name}"`)),
      ...statements,
      ...guards.map((g) => d1.prepare(g.sql)),
    ])
}

/** The DDL wrangler 4.149.0 uses for its tracker (verified with `migrations apply --local`, [[CORE61]] Risks). */
export async function createMigrationTracker(d1: D1Like): Promise<void> {
  await d1
    .prepare(
      'CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
    )
    .run()
}

/** Records `names` as applied, as wrangler would; a name already recorded is left alone. */
export async function recordMigrations(d1: D1Like, names: readonly string[]): Promise<void> {
  if (names.length > 0)
    await d1.batch(names.map((n) => d1.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').bind(n)))
}

/** Removes recorded migrations (a test simulating a database behind its Worker). */
export async function forgetMigrations(d1: D1Like, names: readonly string[]): Promise<void> {
  if (names.length > 0) await d1.batch(names.map((n) => d1.prepare('DELETE FROM d1_migrations WHERE name = ?').bind(n)))
}

export * from './conventions.js'
export * from './reference-tables.js'
export * from './upgrade.js'
export * from './purge.js'
