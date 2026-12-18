// The SQL-boundary check (#769). Three rules keep a second storage engine cheap to add: every unit is compiled then sent as one
// batch; the dialect is a parameter (`qc.dialect`); queries are built with Kysely's builder, not hand-written SQL. Today's debt is
// frozen in `ALLOW` (a shrink-only list, exact in both directions); new debt fails the repo test.
//
// Rules (production TypeScript only: `*.test.ts(x)`, `*.suite.ts`, `*.typecheck.ts` and anything under a `/test/` segment are skipped;
// matches inside comments are ignored):
// - `handwritten-statement`: a whole statement written as a Kysely `sql` template (`sql\`select|insert|update|delete|with ...`, also
//   `sql<Row>\`...`). Sub-expression fragments (`sql\`${a} collate binary\``, a scalar subquery starting with `(`) are not this rule.
//   A plain string or untagged template that starts with a statement (`'select id from t'`) counts too.
// - `sqlite-only`: a SQLite-only construct (`json_each`, `strftime(`, `insert or `, ...) in a file with no dialect branch. A branch is
//   a comparison `dialect === 'd1'` / `!== 'd1'` / `'postgres'` that is not immediately followed by `throw`. A file whose operation is
//   marked `d1Only`, or whose function only throws on a non-D1 dialect (`if (qc.dialect !== 'd1') throw ...`), is D1-only, not
//   portable: it still needs an allow-list entry whose reason says so (no inference beyond that one lookahead).
// - `direct-d1`: a call straight on a D1 handle in shared code (the D1 packages `storage-d1` and `server-d1` are not scanned by any rule):
//   every `.prepare(` and `.batch(`. The operation registry's own `prepare` takes the prepared env first (`op.prepare(env, input)`,
//   `op.prepare({ ...env, ... }, input)`) and is the one form not matched.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export type SqlRule = 'handwritten-statement' | 'sqlite-only' | 'direct-d1'

export interface AllowEntry {
  /** The exact number of hits the file has: more is new debt, fewer is a stale entry. */
  count: number
  /** What the code is and why it is engine-specific. */
  reason: string
}
export type AllowList = Readonly<Record<SqlRule, Readonly<Record<string, AllowEntry>>>>

export interface SqlViolation {
  rule: SqlRule
  /** Relative to the packages root, `/`-separated. */
  file: string
  kind: 'not-allowed' | 'more-than-pinned' | 'fewer-than-pinned' | 'missing-file'
  found: number
  pinned: number
}

/**
 * Directories (relative to the packages root) each rule scans: the code every engine shares. The engine's own packages are out of
 * scope by design: `storage-d1` is the D1 adapter and `server-d1` the D1 composition, where D1 calls and SQLite SQL belong; a second
 * engine brings its own pair (`storage-postgres`, `server-postgres`).
 */
export const SCOPES: Readonly<Record<SqlRule, readonly string[]>> = {
  'handwritten-statement': ['api/src', 'storage/src', 'auth/src'],
  'sqlite-only': ['api/src', 'storage/src', 'auth/src'],
  'direct-d1': ['api/src', 'auth/src'],
}

const HANDWRITTEN = /\bsql\s*(?:<[^`]*?>)?\s*`\s*(?:select|insert|update|delete|with)\b/gi
// The same statement as a plain string or template (no `sql` tag): `'select id from t'`, `\`insert into t ...\``. The lookbehind leaves the
// tagged form to HANDWRITTEN; `select` needs a `from` on its line (or is `select 1`) so prose such as 'Select a stage' is not a hit.
const HANDWRITTEN_STRING =
  /(?<![\w>])['"`]\s*(?:select\s+1\b|select\s[^\n]*?\bfrom\b|insert\s+into\s|update\s+\w+\s+set\s|delete\s+from\s|with\s+\w+\s+as\s*\()/gi

const SQLITE_ONLY = [
  /\bjson_each\b/gi,
  /\bjson_extract\b/gi,
  /\bjson_group_array\b/gi,
  /\bjson_type\b/gi,
  /\bjson_object\(/gi,
  /\bstrftime\(/gi,
  /\bunixepoch\(/gi,
  /\bjulianday\(/gi,
  /\bgroup_concat\(/gi,
  /\bcollate\s+nocase\b/gi,
  /\bglob\s+'/gi,
  /\bpragma_/gi,
  /\bpragma\s/gi,
  /\bsqlite_master\b/gi,
  /\bsqlite_schema\b/gi,
  /\binsert\s+or\s/gi,
]
// A guard that only throws on a non-D1 dialect (`if (qc.dialect !== 'd1') throw ...`) is not a branch: the file is D1-only and needs an entry.
const DIALECT_BRANCH = /\bdialect\s*[!=]==?\s*['"](?:d1|postgres)['"](?!\s*\)?\s*\{?\s*throw\b)/

// Every `.prepare(` except the operation registry's own, whose first argument is the prepared env (`op.prepare(env, ...)`, `op.prepare({ ...env, ... }, ...)`).
const DIRECT_PREPARE = /\.prepare\(\s*(?!env\b|\{\s*\.\.\.env\b)/g
const DIRECT_BATCH = /\.batch\(/g

const count = (text: string, re: RegExp): number => [...text.matchAll(re)].length

/**
 * The text with every comment (line, block, JSDoc) blanked to spaces, newlines kept. String, template and `${}` contexts are
 * tracked so `'http://x'` and a `//` inside a template are not comments. Regex literals are not tracked (a quote in one ends at the line).
 */
export function stripComments(src: string): string {
  let out = ''
  // A stack of contexts: 'code' frames carry a brace depth; a `}` at depth 0 closes a `${` and returns to the template below.
  const stack: Array<{ kind: 'code'; depth: number } | { kind: 'template' }> = [{ kind: 'code', depth: 0 }]
  let i = 0
  while (i < src.length) {
    const top = stack[stack.length - 1]!
    const c = src[i]!
    const next = src[i + 1]
    if (top.kind === 'template') {
      if (c === '\\') {
        out += src.slice(i, i + 2)
        i += 2
      } else if (c === '`') {
        stack.pop()
        out += c
        i++
      } else if (c === '$' && next === '{') {
        stack.push({ kind: 'code', depth: 0 })
        out += '${'
        i += 2
      } else {
        out += c
        i++
      }
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' '
        i++
      }
    } else if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? src.length : end + 2
      for (; i < stop; i++) out += src[i] === '\n' ? '\n' : ' '
    } else if (c === "'" || c === '"') {
      let j = i + 1
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
      out += src.slice(i, j + 1)
      i = j + 1
    } else if (c === '`') {
      stack.push({ kind: 'template' })
      out += c
      i++
    } else if (c === '{') {
      top.depth++
      out += c
      i++
    } else if (c === '}') {
      if (top.depth === 0 && stack.length > 1) stack.pop()
      else top.depth = Math.max(0, top.depth - 1)
      out += c
      i++
    } else {
      out += c
      i++
    }
  }
  return out
}

/** How many hits each rule finds in one file's source (comments ignored). */
export function countHits(source: string): Record<SqlRule, number> {
  const text = stripComments(source)
  const handwritten = count(text, HANDWRITTEN) + count(text, HANDWRITTEN_STRING)
  const sqliteOnly = DIALECT_BRANCH.test(text) ? 0 : SQLITE_ONLY.reduce((n, re) => n + count(text, re), 0)
  const direct = count(text, DIRECT_PREPARE) + count(text, DIRECT_BATCH)
  return { 'handwritten-statement': handwritten, 'sqlite-only': sqliteOnly, 'direct-d1': direct }
}

function* files(dir: string): Generator<string> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (name === 'node_modules') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else if (/\.(ts|tsx|mts)$/.test(name)) yield path
  }
}

const isNonProduction = (rel: string): boolean =>
  /\.(test|suite|typecheck)\.tsx?$/.test(rel) || rel.split('/').includes('test')

const RULES = Object.keys(SCOPES) as SqlRule[]

/** Every hit count per rule and file under `packagesRoot`, files with no hit left out. */
export function scanSql(packagesRoot: string): Record<SqlRule, Record<string, number>> {
  const out: Record<SqlRule, Record<string, number>> = {
    'handwritten-statement': {},
    'sqlite-only': {},
    'direct-d1': {},
  }
  const cache = new Map<string, Record<SqlRule, number>>()
  for (const rule of RULES) {
    for (const dir of SCOPES[rule]) {
      for (const file of files(join(packagesRoot, dir))) {
        const rel = relative(packagesRoot, file).split(sep).join('/')
        if (isNonProduction(rel)) continue
        let hits = cache.get(rel)
        if (!hits) cache.set(rel, (hits = countHits(readFileSync(file, 'utf-8'))))
        if (hits[rule] > 0) out[rule][rel] = hits[rule]
      }
    }
  }
  return out
}

/** Compares the scan with the allow-list, exact in both directions. */
export function checkSqlBoundary(packagesRoot: string, allow: AllowList = ALLOW): SqlViolation[] {
  const scan = scanSql(packagesRoot)
  const out: SqlViolation[] = []
  for (const rule of RULES) {
    const found = scan[rule]
    for (const [file, n] of Object.entries(found)) {
      const entry = allow[rule][file]
      if (!entry) out.push({ rule, file, kind: 'not-allowed', found: n, pinned: 0 })
      else if (n > entry.count) out.push({ rule, file, kind: 'more-than-pinned', found: n, pinned: entry.count })
      else if (n < entry.count) out.push({ rule, file, kind: 'fewer-than-pinned', found: n, pinned: entry.count })
    }
    for (const [file, entry] of Object.entries(allow[rule])) {
      if (file in found) continue
      let exists = true
      try {
        statSync(join(packagesRoot, file))
      } catch {
        exists = false
      }
      out.push({ rule, file, kind: exists ? 'fewer-than-pinned' : 'missing-file', found: 0, pinned: entry.count })
    }
  }
  return out
}

/** Today's debt, frozen: shrink only. Tighten an entry (or delete it) when a file improves; never raise a count or add a file. */
export const ALLOW: AllowList = {
  'handwritten-statement': {
    'api/src/action-requests/operations.ts': {
      count: 2,
      reason:
        'two read-only summary lookups (the send connection mailbox and a reply thread subject) as typed sql templates; portable SQL, not yet moved to the builder',
    },
    'api/src/custom/apply.ts': {
      count: 10,
      reason:
        "plain-string SQL for the custom-schema apply: four live-schema reads over sqlite_master and pragma_table_info, two duplicate probes, and (CORE1042) the count read and the association delete of a drop, and (CORE1062) the rebuild's hold copy and its copy-back, run on a D1 handle or through wrangler (see sqlite-only, direct-d1)",
    },
    'api/src/channels/gmail/push.ts': {
      count: 1,
      reason:
        'the push handler reads watched connections with a join over connection_watches as a sql template; plain SQL, not yet on the builder',
    },
    'api/src/channels/gmail/sync.ts': {
      count: 2,
      reason:
        'the sync state read (connection, mailbox, cursor joins) and the held-message-ids read, both sql templates; plain SQL, not yet on the builder',
    },
    'api/src/channels/gmail/watch.ts': {
      count: 1,
      reason:
        'the due-watches read, a connection and identity join as a sql template; plain SQL, not yet on the builder',
    },
    'api/src/directory/sync.ts': {
      count: 1,
      reason: 'the membership insert-select from a row set, written as a sql template step; not yet on the builder',
    },
    'api/src/directory/owners.ts': {
      count: 1,
      reason:
        'OWNERS_SQL, the live-owner count as a plain string shared by the Worker composition and the bootstrap script, which run it on a D1 handle',
    },
    'api/src/events/feed.ts': {
      count: 3,
      reason:
        'the stable feed page, the single-event read and the cursor sub-select over events, hand-written sql templates around the visibility predicate',
    },
    'api/src/forms/submission.ts': {
      count: 3,
      reason:
        'the form submission programs: blocklist check (uses memberOf), the identity and contact lookup, and the guarded contact name update, all sql templates',
    },
    'api/src/identity/resolve.ts': {
      count: 5,
      reason:
        'identity resolution: the known-identities join, the contact and identity insert-selects, the identity contact_id update and the result read, all sql templates over jsonRows sets',
    },
    'api/src/messaging/capture.ts': {
      count: 12,
      reason:
        'message capture: the existing-message lookups and the insert-selects for threads, files, messages, attachments, interactions, participants and the source rows, as sql template steps over jsonRows sets',
    },
    'api/src/messaging/pipeline.ts': {
      count: 1,
      reason:
        'the stored-messages lookup by external id (already uses memberOf) written as a sql template; not yet on the builder',
    },
    'api/src/connections/disconnected.ts': {
      count: 1,
      reason: 'the connector connection read before a disconnect, one typed sql template (CHN1071 D22)',
    },
    'api/src/connectors/host.ts': {
      count: 2,
      reason:
        'the host connection lookups (one connection with its address, the connector connections), typed sql templates (CHN1070 D15)',
    },
    'api/src/connectors/transport.ts': {
      count: 2,
      reason:
        'the connector send connection check (also uses json_each, see sqlite-only) and the thread subject read, typed sql templates (CHN1071 D21)',
    },
    'api/src/messaging/inject.ts': {
      count: 3,
      reason:
        'the connection and replied-to message reads of messages.inject and the captured message lookup, typed sql templates (CHN1071 D19)',
    },
    'api/src/messaging/send.ts': {
      count: 3,
      reason:
        'the send connection lookups (Gmail and connector, which also use json_each, see sqlite-only) and the thread messages-with-sources read, all typed sql templates',
    },
    'api/src/outbox.ts': {
      count: 1,
      reason:
        'the events outbox insert-select from a row set (jsonRows and bind helpers, so dialect-neutral SQL) written as one sql template',
    },
    'api/src/schema/operations.ts': {
      count: 2,
      reason:
        'schema.get reads sqlite_schema with pragma table-valued functions as sql templates; D1 only, answers 501 elsewhere (see sqlite-only)',
    },
    'api/src/sync/request.ts': {
      count: 1,
      reason:
        'the due-connections read (connection and sync-state join) as a sql template; plain SQL, not yet on the builder',
    },
    'api/src/webhooks/sender.ts': {
      count: 1,
      reason:
        'the per-agent event visibility read (ids filtered through the feed predicate) as a sql template; not yet on the builder',
    },
    'storage/src/program.ts': {
      count: 1,
      reason:
        'the bounded-set wrapper: the runtime wraps an already compiled read in select * from (...) limit ? to enforce the set cap; text over compiled SQL, the same on both dialects',
    },
    'storage/src/assert.ts': {
      count: 2,
      reason:
        'the unit assertion: an insert-select on D1 and a select on Postgres, deliberately dialect-specific escape hatches that branch on qc.dialect',
    },
  },
  'sqlite-only': {
    'api/src/action-requests/definition.ts': {
      count: 1,
      reason:
        'json_extract over the request arguments in a d1Only operation (D26: 501 on other engines); no dialect branch',
    },
    'api/src/connections/capture-owner.ts': {
      count: 2,
      reason:
        "json_each over a connection's capabilities JSON text in the capture-owner predicate, in a d1Only operation and the d1Only Google callback ([[CHN1069]] D13); no dialect branch",
    },
    'api/src/connections/capture-settings.ts': {
      count: 2,
      reason: 'json_group_array subqueries; the read only throws on a non-D1 dialect (D1 only), which is not a branch',
    },
    'api/src/custom/apply.ts': {
      count: 7,
      reason:
        "applies custom schema to a live D1: sqlite_master and pragma_table_info introspection and group_concat duplicate probes, and (CORE1062) the rebuild's PRAGMA defer_foreign_keys, run on a D1 handle (see direct-d1)",
    },
    'api/src/erasures/classify.ts': {
      count: 3,
      reason:
        'json_each and json_extract finding the attendees of an identity inside a calendar event before or after, and the set of those identities, in the D1-only erasure (CORE980 D18a, CORE982); no dialect branch',
    },
    'api/src/erasures/engine.ts': {
      count: 4,
      reason:
        'json_each and json_extract matching the blocked_senders entries inside a connection event before or after, and the set of removed addresses, in the D1-only erasure engine (CORE875 D31); no dialect branch',
    },
    'api/src/erasures/engine-plan.ts': {
      count: 2,
      reason:
        'json_each over the identity ids on the erasures row (the person) and over the contact ids of a merge chain in the D1-only erasure engine (CORE875, CORE893, CORE923); no dialect branch',
    },
    'api/src/custom/ddl.ts': {
      count: 3,
      reason:
        'generates SQLite STRICT-table DDL with GLOB, strftime and json_type CHECK constraints; the DDL is D1 only by construction',
    },
    'api/src/events/feed.ts': {
      count: 3,
      reason:
        'json_extract over the events before/after JSON in the visibility predicate for edges and owner-scoped types; no Postgres branch yet',
    },
    'api/src/forms/ingress-read.ts': {
      count: 1,
      reason: 'a json_group_array subquery; the read only throws on a non-D1 dialect (D1 only), which is not a branch',
    },
    'api/src/connectors/transport.ts': {
      count: 1,
      reason:
        'json_each over the connection capabilities JSON text in the send connection check; no Postgres branch yet (CHN1071)',
    },
    'api/src/messaging/send.ts': {
      count: 3,
      reason:
        'json_each over the connection granted_scopes and capabilities JSON text in the send connection lookups; no Postgres branch yet',
    },
    'api/src/resources/connections.ts': {
      count: 3,
      reason:
        "strftime for the database's clock and window start in the `syncing` derived field of a d1Only resource ([[UI827]] D3, D6), and json_each over granted_scopes in the `capabilities` read of a built-in connection ([[CHN1069]] D20); no dialect branch",
    },
    'api/src/resources/forms.ts': {
      count: 1,
      reason: 'collate nocase on the form name duplicate check in a d1Only resource (501 on other engines)',
    },
    'api/src/resources/job-failure.ts': {
      count: 1,
      reason:
        'json_object builds the `failure` derived field from the record row in two d1Only resources (connection_purges, erasures; [[CORE932]]); no dialect branch',
    },
    'api/src/schema/catalog.ts': {
      count: 1,
      reason:
        'the agents.scopes description prints a json_each example query for people and agents to run on D1 ([[CORE817]] D25); it is text, not a statement the code runs',
    },
    'api/src/schema/operations.ts': {
      count: 5,
      reason:
        'sqlite_schema and pragma_* table-valued functions for schema.get; the operation throws 501 on a non-D1 dialect, which is not a branch',
    },
    'api/src/storage/bag-filter.ts': {
      count: 5,
      reason:
        'the additional_props bag filter uses json_type, json_extract and json_each on every built-in list with no dialect branch and no d1Only mark; a Postgres branch belongs with the Postgres work',
    },
  },
  'direct-d1': {
    'api/src/custom/apply.ts': {
      count: 5,
      reason:
        'applies a custom-schema plan straight on a D1 handle: prepare for the live-schema reader, the duplicate probes and the drop counts, and one batch of prepared DDL statements',
    },
  },
}
