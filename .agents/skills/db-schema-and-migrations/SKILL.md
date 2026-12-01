---
name: db-schema-and-migrations
description: Preferences and patterns for database work in packages/db — Kysely migrations, Neon Postgres, UUID v7, RLS in the same migration as the table, generated types, and how to test migrations without destroying data. Use when creating or modifying tables, writing migrations, writing tests that touch the schema, or working with the DB layer.
---

# Database Schema & Migrations

Reference for database work in `packages/db`. Much of it is inherited from the predecessor product, where each rule below
cost a real incident; Vibase starts from **one squashed baseline migration** and applies the same
discipline from there.

## Stack

- **Neon Postgres.** Dev, test and prod are separate databases (prod is its own Neon project, not shared
  with any other product).
- **Kysely**: a query builder, not an ORM. Kysely's built-in `Migrator` with `FileMigrationProvider`; no
  `kysely-ctl`, no third-party migration tool.
- **Drivers.** The Worker uses `pg` through Hyperdrive (see `hyperdrive-pg-rls`). Node tooling (migrations,
  scripts, codegen) uses `pg` today against local Postgres ([[CORE1]]). The predecessor needed
  `@neondatabase/serverless`'s `Pool` for Node tooling against Neon, because the native `pg` driver showed
  `read ETIMEDOUT` from Node 22 (dual-stack DNS timing); verify that before pointing tooling at Neon.
- **Raw bodies stay out of Postgres.** Email bodies, attachments and captured payloads go to R2 behind the
  `ObjectStore` interface; Postgres holds metadata and a pointer.

## Primary keys: UUID v7

All tables use **UUID v7** via the `pg_uuidv7` extension:

```ts
.addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`uuid_generate_v7()`))
```

**Never `gen_random_uuid()`** (v4). v7 is time-ordered: better index locality, and "everything since event
X" cursors over a feed are a plain `id > $cursor`. Caveat: ids minted in the **same millisecond** are not
monotonic (the random bits decide the order). Any test or query that relies on "latest row by id" across
rows inserted in one transaction is flaky; pin explicit ids in fixtures or separate the writes in time.
To assert the order a transaction *emitted* rows in (events), order by `ctid` on a table that is only
ever inserted into and was truncated before the test: one backend appending to a fresh heap gives ctid in
insert order (`packages/api/src/identity/merge.integration.suite.ts`, [[CORE2]]). That is a test device,
not a product ordering: no reader can recover intra-transaction order from same-millisecond ids. It holds
**only on a fresh heap**: on a long-lived database (`vault_dev`) inserts reuse freed space, so smoke and
e2e checks there compare the set and count of event types, never ctid order ([[CORE27]] review). [[API6]]
D13 moves `events.id` to PG18's native `uuidv7()` (monotonic within a backend); after it lands, order by
`id` in tests and smokes alike.

## Writing migrations

Files live in `packages/db/migrations/`, TypeScript, date- and number-prefixed (`20261020_001_baseline.ts`).
Each exports `up()` and `down()`. Migrations are **forward-only in practice**: `down()` exists for
completeness but is never run against anything you care about (see "Testing" below).

```ts
import { type Kysely, sql } from 'kysely'

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('example')
    .addColumn('id', 'uuid', (col) => col.primaryKey().defaultTo(sql`uuid_generate_v7()`))
    .addColumn('organization_id', 'uuid', (col) => col.notNull().references('organizations.id').onDelete('cascade'))
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()
  // RLS in the SAME migration that creates the table. See Conventions.
}
```

**A plan's hardcoded migration number can go stale before you write the file.** Another cycle may land a
same-day migration and claim it first. Right before creating a migration, list `packages/db/migrations/`
and confirm the number is the next free one.

**A free number does not mean `db:migrate` will run.** If a shared dev database has recorded a migration
from a different, unmerged branch whose file was never committed, Kysely refuses to apply *anything*:
`corrupted migrations: previously executed migration <name> is missing`. The error names the *missing*
file, not yours, so grep it for that filename before assuming your number is the problem. Fix by picking a
number free of both the repo listing and the error, or by restoring or removing the other branch's file;
never by editing the `kysely_migration` table by hand. `db:test:reset` rebuilds the test database from
scratch and is immune; use it for automated verification and treat only the live-dev smoke as blocked.

Commands:

```bash
pnpm db:migrate        # apply pending to the dev database
pnpm db:test:reset     # rebuild the test database (refuses names without "test")
pnpm db:test:worktree  # private per-worktree test database; `--drop` removes it
pnpm db:codegen        # regenerate src/types.generated.ts
```

Staging and prod (Neon) migrations go through the deploy flow (`ship-branch`) or the Neon tooling; never
point a local migrate run at a shared database casually. A **per-worktree test database** is the default:
a shared test database plus a concurrent reset produces fake deadlocks and "column does not exist".

## Types

Types are **generated** from the live schema: after migrating, `pnpm db:codegen` regenerates
`src/types.generated.ts`. **Never edit the generated file.** Narrowing (string-literal unions for
status-like columns, JSONB shapes) goes in `src/types.ts`, which re-exports the refined `Database` type.

- **Narrowing a column that has a DB default needs `Generated<>` inside the override**, or every insert
  that relied on the default stops compiling. Codegen types a defaulted column `Generated<string>`; a bare
  `Override<Gen, { col: Narrow }>` makes it required. Use `Override<Gen, { col: Generated<Narrow> }>`. Check
  `\d <table>` for a `column_default` first.
- **Narrowing can break functions that return the row type without an annotation** (`TS2742: inferred type
  cannot be named`). Add the explicit return type (`Promise<Selectable<Table> | null>`). Run
  `pnpm -r typecheck` right after adding an override.
- **A new Postgres column type can introduce an undeclared codegen dependency.** `kysely-codegen` maps some
  types to an npm package (`interval` → `postgres-interval`) and emits an import for it. If it's only
  transitively installed, typecheck fails on the generated file with `Cannot find module`. Add it as a real
  dependency.
- **A column type that `pg` decodes into a class instance is a production hazard, not a typing problem.**
  `interval` becomes a `PostgresInterval` object, and a Cloudflare Workflow cannot serialize a class
  instance across a `step.do` checkpoint, so any step that `selectAll()`s the table throws `DataCloneError`
  the moment a row has a value. This took down the predecessor's whole extraction pipeline for ~10 hours with green
  tests, because Node's `structuredClone` is more lenient than workerd. Register a type parser in
  `packages/db/src/pg-types.ts` that keeps such types as text, mirror the shape in `types.ts`, and read
  `cloudflare-workflows`. `bigint` is *not* a hazard: pg decodes it as a plain string.

## Conventions

- **Tenancy.** Every tenant table gets `organization_id` (the RLS gate) **and** `user_id` or an actor
  reference (attribution), with RLS policies **enabled and forced**, in the same migration. The boundary is
  the organisation, not the user. A consultant is a principal with memberships in many organisations.
- **Timestamps.** `created_at timestamptz NOT NULL DEFAULT now()` and, on mutable tables, `updated_at` with the
  same default. **No trigger stamps them**: the application writes every timestamp from its unit clock on both
  engines ([[CORE36]] D2; migration 006 dropped `set_updated_at` and `app.set_updated_at()`, and the
  schema-invariants test keeps them gone). Never add a trigger that writes a column the app owns.
- **CITEXT** for email addresses (`CREATE EXTENSION IF NOT EXISTS "citext"`), plus a lowercase-ASCII CHECK. On
  citext, `email = lower(email)` is always true: compare as text,
  `CHECK (email::text = lower(email::text) AND email::text ~ '^[ -~]*$')` ([[CORE36]] D7, migration 006).
- **A lifetime is a fixed duration, written in hours.** `now() + interval '14 days'` adds calendar days in
  the session's `TimeZone`, so across a DST change the result is 13 days 23 hours or 14 days 1 hour. Write
  an expiry as `interval '336 hours'` (absolute), and compute it in SQL so it equals `created_at + lifetime`
  exactly ([[CORE27]] review).
- **JSONB defaults** are `DEFAULT '{}'::jsonb`, not `DEFAULT '{}'`.
- **A bare scalar into a jsonb column needs `JSON.stringify`.** `pg` auto-serializes plain objects and
  arrays but not bare numbers, strings or booleans; those go over the wire as raw text and Postgres's
  text→jsonb cast accepts only values that happen to be valid JSON. Event payload `before`/`after` values
  that can be scalars must be stringified explicitly.
- **Intra-tenant references are composite foreign keys.** Postgres checks a foreign key without RLS, so
  a plain `company_id → companies(id)` accepts another organisation's id. Give the target
  `UNIQUE (organization_id, id)` and reference `(organization_id, <col>) → <target>(organization_id, id)`
  (`packages/db/migrations/20261018_003_identity_model.ts`, [[CORE2]]). A self-reference
  (`contacts.merged_into_id`) is added with `ALTER TABLE` after the unique constraint exists.
  On D1 (SQLite) the parent of a composite FK must have a UNIQUE index on exactly those columns, or every
  insert fails with `foreign key mismatch`; a table whose id is already the primary key (`agents`) gets an
  additive `CREATE UNIQUE INDEX … (organization_id, id)` in the migration that first references it
  (the webhook tables in `packages/storage-d1/migrations/0001_genesis.sql`, [[API7]]).
- **A new foreign key to `contacts(id)` must join merge's re-point list** (`CONTACT_REFERENCES` in
  `packages/api/src/identity/merge.ts`) or its exemptions; `merge-catalog.integration.suite.ts` fails
  otherwise ([[CORE2]] D11). A `__c` or custom-object reference to contacts needs no entry: merge derives it from the
  composed definitions, and the suite counts it on an extended D1 ([[CORE556]]).
  The same suite treats any `<x>_id` + `<x>_type` column pair as a polymorphic reference that might name a contact.
  A new table with such a pair that never names a contact (an event position, such as `webhook_deliveries.event_id`)
  goes into `CONTACT_NON_FK_EXEMPTIONS` ([[API219]]).
- **Index names** `idx_{table}_{columns}`; unique `idx_{table}_{purpose}_unique` or inline `.unique()`.
- **Conflicts: `ON CONFLICT`, not catch-and-retry.** A caught `23505` inside a transaction does not save it;
  the transaction is already aborted. When the unique index is partial, the `onConflict` clause must repeat
  the predicate (`.where('kind', '=', 'email')`).
  A bare `ON CONFLICT DO NOTHING` swallows a conflict on **every** unique constraint, not only the key you meant:
  on a table with a second unique key (`auth_users.email` beside `id`), read each intended row back and compare it
  to what you meant to write, or a row of another plan or run passes silently ([[OPS392]] P4: the control batch's
  read-back).
- **A column ordered by `fractional-indexing` keys must be `COLLATE "C"`.** Those keys assume bytewise
  ordering (`'Zz' < 'a0'`); the default locale collation sorts them wrongly and *deterministically*, which
  looks like the same-millisecond UUID flake and invites the wrong diagnosis.
- **Retiring what produces a `CHECK (col IN (...))` value does not mean removing it from the CHECK.**
  Narrowing a CHECK validates every existing row. Stop producing the value in code; remove it from the CHECK
  only once no live row carries it, in a separate migration.
- **A migration's backfill must be self-contained and exported** so its test can call it: `db:test:reset`
  migrates an empty database, so an in-migration backfill touches nothing and ships untested. Snapshot any
  constants it needs inside the migration (never import from `src/`; a later move would break every replay),
  and test it against fixture rows inside a rolled-back transaction.
- **Re-scoping a unique index silently breaks every `onConflict` target that named the old columns.**
  Nothing fails at typecheck; Postgres says `there is no unique or exclusion constraint matching the ON
  CONFLICT specification` the first time the conflict path fires. After adding, dropping or re-scoping a
  unique index, grep tests and code for `.onConflict` / `ON CONFLICT` on the old column set.
- **Tenant-column defaults hide missing tenancy.** If a table's `organization_id` has a session-scoped
  `DEFAULT`, a test insert that omits it silently picks up the session's organisation. Vibase's test pool
  presets nothing (see `api-routes`), so every fixture insert names its organisation explicitly.

## Append-only tables, vocabularies and sources ([[CORE25]])

- **Open vocabularies are held as data, in the CRM reference tables** ([[CORE721]] D5, [[CORE773]] D7, D11): `identity_kinds`,
  `channels`, `message_kinds`, `interaction_kinds`, `connection_providers`. Each is one `TEXT PRIMARY KEY NOT NULL` column named
  as the referencing column, `STRICT`, with a named foreign key on every referencing column; a new value is a row, never a
  rebuild. Their rows are schema, not data (`clearD1` keeps them; the list is `CRM_REFERENCE_TABLES` in
  `@vibase/storage-d1/test`, which the conventions test also reads, so a new reference table joins it). The CRM genesis seeds
  them ([[CORE758]] D3). While genesis is open a new value is an edit of that `INSERT`, landed in the same commit that widens
  the code constant (`IDENTITY_KINDS`; `CHANNELS`, `MESSAGE_KINDS`, `INTERACTION_KINDS`, `CONNECTION_PROVIDERS` in
  `@vibase/api`), so each code-to-table drift test holds on every commit; once genesis is frozen again it is a numbered
  migration holding one `INSERT`. A vocabulary that a planned channel will not extend (`direction`, participant roles,
  attachment types, association relations, statuses) stays a named CHECK ([[CORE773]] D9). `identities.value` keeps CHECKs
  for the two standard formats only (email, E.164 phone). SQLite's foreign key refusal names no constraint.
- **Append-only by grant on Postgres, by trigger on D1.** A capture table gets `SELECT, INSERT` for `vault_authenticated`
  and no `UPDATE`/`DELETE` (migration 008); D1 has no grants, so each capture table has
  `CREATE TRIGGER <table>_append_only BEFORE UPDATE ON <table> BEGIN SELECT RAISE(ABORT, 'append_only'); END;`. There is
  no delete trigger, so `clearD1` still works. The engine audit reads neither, so `NOT_COMPARED` names the difference;
  `migration-008`, `schema-invariants` and the D1 schema test assert it. A table that is soft-deleted (the link tables) gets a column-level
  `UPDATE (deleted_at, updated_at)` instead, plus any column a command re-points (merge moves `contact_files.contact_id`).
- **Probe D1's SQLite by behaviour, not by version.** `sqlite_version()` is not authorised in D1 or Miniflare
  (`not authorized to use function`); run the feature you need (an ordered `json_group_array`, a trigger) instead ([[CORE25]]).
- **The D1 splitter knows triggers.** `splitStatements` (`@vibase/storage-d1/test`) ends a `CREATE TRIGGER` at the line that
  closes it with `END;`; wrangler applies the same file as written.
- **Source tables are machinery** (`message_sources`, `thread_sources`): no events, no API; the provider's ids map to ours.
  Since `0010` ([[CHN140]]) their `connection_id` is a composite FK to `connections`; since `0024` ([[CHN421]]) it
  is nullable beside a `form_id` FK to `forms`, exactly one set (below).
- **Adding a foreign key to an existing D1 table is a rebuild** (`connections` and the source tables in genesis, from `0010_gmail_capture.sql`, are the worked example):
  `PRAGMA defer_foreign_keys = on;`, create `<t>_new` with the key, `INSERT … SELECT` the explicit column list, `DROP`,
  `RENAME`, then re-create **every** index and trigger the old table had (they go with the drop). Diff the new definition
  against the original migration's, column by column. Test it as a migration over data (apply up to the previous file
  into a database with rows, then the new one alone; snapshot the other tables) and with an absence mutation that drops one
  re-created trigger. Expect a ripple: every test kit and smoke that raw-inserts the child rows must now seed the parent
  first (CHN140 added `ensureConnection` to `packages/api/src/test/capture-kit.ts` and fixed seeds in `server-d1`'s
  `compose.test.ts` and `measured-limits.test.ts`). Before migrating a deployed database, check the child table holds no
  row the new key would refuse: the copy aborts the whole migration.
- **Rebuilding a table other tables reference (a parent) goes through a side table, not `<t>_new` + `RENAME`.** With
  children holding rows, `DROP TABLE <t>` under `defer_foreign_keys` raises the deferred FK counter and the rename does
  not clear it, so the migration fails at commit. Instead: `CREATE TABLE <t>_backup AS SELECT * FROM <t>`, `DROP <t>`,
  `CREATE TABLE <t>` with the new definition, `INSERT … SELECT` the explicit column list from the backup (these inserts
  clear the counter), `DROP <t>_backup`, then re-create every index and trigger. Re-create the pair's unique index
  `idx_<t>_organization_id_id` (C5, never a table-level `UNIQUE (organization_id, id)`) before the children are
  written: their composite FKs depend on it. Test it over data with child rows present and
  `PRAGMA foreign_key_check` empty after (the `identities` rebuild, `identities-unattached-schema.integration.test.ts`,
  [[CORE408]]). [[CORE721]]'s rebuild, with a first-statement `unit_assertion` guard that refuses the whole migration
  when an existing row would fail a new CHECK, is the worked example: it is now folded into genesis ([[CORE758]]) and
  its file is in git at `c5f83682`.
- **A rebuild's test compares each re-created index and trigger by its `sqlite_master.sql`, not by its name.** If the test
  compares names only, a re-created index with a wrong column list still passes ([[CHN421]]'s first review). For an
  independent check before review, apply `0001..N-1` to a scratch file with the `sqlite3` CLI, dump `sqlite_master` for
  the rebuilt tables, apply `N`, and diff: only the intended changes may show. macOS `sqlite3` has no `fts5`, so `0014`
  errors there; that is harmless unless a rebuilt table has a search index.
- **A row owned by one of two sources** (`message_sources`/`thread_sources` since [[CHN421]] D10):
  make both keys nullable, each with its own composite FK; add an exactly-one CHECK (`(a IS NULL) <> (b IS NULL)`, named
  `<table>_one_source`); give each key its own plain unique index. NULLs never conflict, so each insert names its own
  key's index as the `ON CONFLICT` target. Every read filters on the caller's own column, never on `coalesce(a, b)`.
- **D1 refuses `pragma_table_info` in a join** (`pragma_table_list` joined to `pragma_table_info(name)`); query it
  once per table ([[CORE315]] `custom/table.integration.d1.test.ts`).
- **A D1 `INTEGER PRIMARY KEY` needs an explicit `NOT NULL`.** It is the rowid, but `pragma_table_info` reports
  `notnull = 0` without it, so `schema.get` publishes the key as `nullable: true`. `INTEGER PRIMARY KEY AUTOINCREMENT
  NOT NULL` still auto-assigns. `AUTOINCREMENT` creates `sqlite_sequence` (hidden from `schema.get`), which clearing the
  table does not reset: compare relative order in tests, never absolute values (`events.seq`,
  [[API105]]).
- **Vocabulary CHECKs are named identically on both engines** (`<table>_<purpose>`) so the schema audit needs no difference.
  Widening one later is a Postgres `DROP/ADD CONSTRAINT` and, on D1, a table rebuild under `PRAGMA defer_foreign_keys` (a parent table rebuilds through a side table, above): budget for it.
- **A new FK onto `identities` joins `IDENTITY_REFERENCES`** (`packages/api/src/identity/merge.ts`), like a FK onto contacts joins `CONTACT_REFERENCES`.
- **The `integer` kind.** `position`/`version` are `integer`, `size_bytes` is `bigint` on Postgres and `INTEGER` on D1;
  `pg` returns bigint as text, so `codecs.integer` (in `toRecord` and the engines' decoders) reads a safe integer from a number or a
  decimal string and refuses anything else. No global `pg` type parser. `bind` casts to `bigint` on Postgres.

## Roles, grants and policies

Established by the baseline ([[CORE1]], `packages/db/migrations/20261017_001_baseline.ts`).

- **Roles are namespaced and cluster-wide:** `vault_authenticated` (NOLOGIN, RLS applies),
  `vault_service` (NOLOGIN, BYPASSRLS), `vault_app` (LOGIN NOINHERIT, member of both, no privileges of its
  own). They are created idempotently in a `DO` block that also `ALTER`s all three, so attributes converge
  on a cluster where they already exist. The migration grants both group roles to `CURRENT_USER` too.
  Every Vibase database on a cluster (dev, test, each worktree) shares them, so **`down()` never drops
  roles**. Never touch other products' roles (`anon`, `authenticated`, `service_role`) on a shared cluster.
- **Grants are minimal, per table, in the migration that creates the table.** `vault_service` gets
  `SELECT, INSERT, UPDATE` (narrowed from `ALL` by `20261017_002_service_role_grants.ts`, [[CORE12]]): no
  `DELETE`/`TRUNCATE` (soft delete; a spec that truly hard-deletes machinery rows grants `DELETE` on those
  tables only), `events` exactly `SELECT, INSERT`, and nothing on `kysely_migration*`.
  `vault_authenticated` gets only what tenants need (no `DELETE`/`TRUNCATE` anywhere, `events` exactly
  `SELECT, INSERT`); `vault_app` gets nothing directly.
- **Tenant grants are column-level where a table mixes tenant-writable and machinery columns**
  (`packages/db/migrations/20261020_005_directory.ts`, [[CORE27]] P3, [[CORE29]]): `memberships`
  has no tenant `INSERT` or `UPDATE` (the directory sync writes under the service role); `agents` `UPDATE (name, scopes, disabled_at, updated_at)`; `api_keys` `SELECT` on every column except
  `key_hash`, plus `UPDATE (revoked_at, updated_at)`. Start narrow: widening later is a one-line grant, narrowing
  breaks callers. **A column-level `UPDATE` grant must include `updated_at`** whenever tenants update the
  table: the app stamps it on every write (D2 above), so a grant without it fails `42501` on the first
  prepared update (`20261026_007_admin_app_clock_grants.ts`, [[CORE40]] P3). Pin the grant with a
  `has_column_privilege` test that also asserts nothing else widened (`src/migration-007.integration.postgres.test.ts`). `SELECT … FOR UPDATE` needs `UPDATE` on at least one column of the table, so a
  column-level `UPDATE` grant also covers the row lock. A column left out of the `SELECT` grant must also
  be left out of the definition's `record` (`api-routes`: generic reads name their columns). A new table needs its own
  `GRANT`s **to both group roles**: there are no default privileges, and a table without a `vault_service`
  `SELECT` fails the invariants suite. `schema-invariants.integration.postgres.test.ts` enforces these rules
  across every table.
- **`REVOKE ALL ON ALL TABLES` also hits Kysely's tables.** The Migrator creates `kysely_migration*` before
  running `up()`, so a schema-wide `GRANT`/`REVOKE` in a migration covers them; name tables explicitly.
- **RLS is enabled and forced on every table** (identity tables too), with policies `TO vault_authenticated`
  named `<table>_tenant`. Policies call **`app.current_organization_id()`**, never `current_setting(...)`
  directly; the invariants test checks every policy expression.
- **An `INSERT` policy on a table whose `SELECT` policy cannot see the new row yet means no `RETURNING`.**
  `RETURNING` applies the `SELECT` policies to the inserted row and fails the insert if they reject it.
  A tenant creating an agent inserts its `principals` row under `principals_insert_agent`
  (`WITH CHECK (kind = 'agent' AND app.current_organization_id() IS NOT NULL)`), but `principals_tenant`
  admits a principal only once its `agents` row exists. So mint the id first
  (`SELECT uuid_generate_v7()`), insert the principal without `RETURNING`, then the child row with that id
  (`packages/api/src/resources/agents.ts`, [[CORE27]] P4).

## Environment

| Variable | Connects as | Used by | Default |
|---|---|---|---|
| `MIGRATION_DATABASE_URL` | database owner | `db:migrate`, `db:codegen` | `postgresql://localhost/vault_dev` |
| `DATABASE_URL` | `vault_app` | the app ([[CORE12]]) | none |
| `TEST_DATABASE_URL` | database owner | reset script, migration/invariant tests, `createOwnerTestDb` | `postgresql://localhost/vault_test` |
| `TEST_APP_DATABASE_URL` | `vault_app` | `createTestDb` | `TEST_DATABASE_URL` with user `vault_app` |

`pnpm db:test:worktree` writes both test URLs to `packages/db/.env.test.local`, which `src/test-setup.ts`
loads (a value already set in the shell wins). Codegen must run as the owner: `vault_app` can't read the
schema. Every helper that truncates or drops calls `assertTestDatabaseName` first.

## Testing migrations, and why you never round-trip `down()`

General test-writing rules (red first, no leaked state, flakes) are in `writing-tests`; this section is the migration-specific part.

Every consequential migration gets a paired integration test, `packages/db/src/migration-NNN.integration.postgres.test.ts`,
using a raw `pg.Pool` against `TEST_DATABASE_URL` (not the API test harness). It **asserts the resulting
schema** by inspecting `information_schema` and `pg_catalog` on the already-migrated test database
(`db:test:reset` migrates to latest and refuses any name without "test").

A migration test must **never**:

- call `migrator.migrateTo(...)` or `migrateDown()`, or
- point its connection at the dev database or any real or shared one.

**Down-migration chains are destructive by design.** Kysely's `migrateTo(target)` runs *every* `down()` from
latest back to the target, so "testing one migration's down" drags the whole chain through the destructive
ones; a single round-trip of a tenancy backfill once collapsed all real dev data into per-user orgs. If
reversibility is genuinely the thing under test, create a uniquely named ephemeral scratch database inside
the test (`vault_test_mig_<rand>`), round-trip there, and drop it in `afterAll`. Default to schema-assertion
tests.

- **See the migration test fail before writing the migration.** Run it alone on the test DB, at the old
  schema, and check that it fails on the missing column or table. Then write the migration, run codegen
  and update the seeds. If the migration and the generated types come first, nothing proves the test
  asserts the change rather than the baseline ([[CORE3]] cycle 1; `execute-cycle` §3).
- **A migration test lives until its migration is applied in prod, then it is deleted.** It asserts against
  the *latest* schema, so afterwards it can only fail for a later migration's legitimate change, and "fixing"
  it makes migration N's test describe migration M's change. A later migration that breaks an earlier test
  deletes the broken assertion in the same change; it never rewrites it to the new shape.
- **Invariants that must hold forever** go in `packages/db/src/schema-invariants.integration.postgres.test.ts`,
  written against the current schema across *every* matching table (today's intent: every table with
  `organization_id` also has an actor column, RLS enabled and forced, and at least one policy).
- **Never assert a literal for a value the migration copies from a live source**; assert against the source.
- **Clean up in `afterEach`, not on the success path**, and delete only the exact rows *this* test seeded,
  addressed by their own ids; never a "nothing references it" query against shared reference data. A single
  failure otherwise leaves rows behind and the next run fails on an unrelated unique violation.
- **Run the `db` and `api` suites serially** against one database; two at once is the same concurrency
  hazard as two sessions. Inside a package, Vitest 4+ has no `poolOptions.forks.singleFork`: use
  `pool: 'forks'` with `fileParallelism: false`.
- **`now()` is the transaction's start time.** An `updated_at > created_at` check inside one rolled-back
  transaction can never pass, however long it sleeps. Use separate committed statements and clean up in
  `finally`, or compare against `clock_timestamp()`.
- Constraint checks (`23514`, `23505`) run inside a transaction on the owner pool that the test rolls back,
  and assert the SQLSTATE.
- Kysely 0.29 exports `Migrator` and `FileMigrationProvider` from `kysely/migration`, not the root.

## D1 schema conventions ([[CORE679]])

The D1 schema follows eight rules, each named in the test that reports it. `packages/storage-d1/src/conventions.integration.test.ts`
applies the migrations to an empty local D1 and runs the checker (`@vibase/storage-d1/test`: `checkConventions`,
`readCatalogue`) over the live catalogue, so a new migration, a rename or a custom table is held the moment it exists. The
checker is proven rule by rule on one violating table each in `src/test/conventions.test.ts`.
The same test runs over the control database (`control-migrations/0001_genesis.sql`, below its `auth_*` block), and `packages/api/src/custom/ddl-conventions.integration.d1.test.ts` runs it over a D1 with a custom object and an `extend` on each built-in, so `ddl.ts` (named CHECKs, the parenthesised nullable forms, the unique pair index) is held by the same rules; `ddl.ts` keeps its own copy of the canonical expressions and that test proves the copy matches. A custom field named `x_id`, `x_at` that is not a reference or a timestamp is not refused (the checker never runs on an instance).

| Rule | Name | Says |
|---|---|---|
| C1 | `id_check` | A column named `id`, `*_id` or `*_by` is a foreign key onto a checked id column (and has no id CHECK), or carries the canonical `<table>_<column>_uuid` CHECK (full UUID shape, `c IS NULL OR (...)` when nullable). Composite keys cover their non-`organization_id` column. |
| C2 | `timestamp_check` | A `*_at` / `*_until` column is `TEXT` with the canonical `<table>_<column>_timestamp` CHECK (the `strftime` form). |
| C3 | `check_named` | Every CHECK is `CONSTRAINT <table>_<what>`, unique in the database; `_uuid`, `_timestamp`, `_length` are reserved for the canonical expression; a CHECK over several columns is a table constraint. |
| C4 | (a test in `@vibase/api`) | A built-in declaration's `maxLength` is a `<table>_<column>_length` CHECK (`length(c) BETWEEN min AND max`, or `<= max`; `c IS NULL OR (...)` when nullable), and a `_length` CHECK on a built-in column with no declared `maxLength` fails: `packages/api/src/declarations/length-checks.integration.d1.test.ts` compares both ways on a database built from genesis. Extension (`__c`) columns are outside it; their `_length` CHECK takes `TEXT_MAX` and is held by C3. A system writer of a limited column (capture, the form mapper, merge) must cap or refuse as the API would ([[CORE683]] D12). |
| C5 | `org_id_unique` | "Unique per organisation and id" is only `CREATE UNIQUE INDEX idx_<table>_organization_id_id ON <table> (organization_id, id)`, never a table constraint; a composite key onto it needs that index. |
| C6 | `index_named` | Indexes are `idx_<table>_<what>`. |
| C7 | `strict` | Every table is `STRICT`. |
| C8 | `keyword_case` | SQL keywords upper case outside string literals and quoted identifiers (functions stay lower case). |

Outside the rules: `auth_*` (Better Auth's), FTS5 tables and their shadow tables, `d1_migrations`, `_cf_*`, `sqlite_*`.
Layout (identifiers unquoted unless SQL requires, one column per line, a table's indexes after it) is held by review.
**Adding an exemption** (a column named like an id or a timestamp whose values are not): add an entry to
`CONVENTION_EXEMPTIONS` in `src/test/conventions.ts` with its database (`crm` or `control`), table, column and the reason; confirm
against the code that writes it that it is never a UUID Vibase mints. The checker reports an entry whose table or column no
longer exists as `exemption_stale`, so a rename must edit the list in the same change. **Changing or adding a rule**:
grep `.agents/skills/` for DDL advice in the old form and fix it in the same change (the parent-rebuild recipe above
still said "keep `UNIQUE (organization_id, id)`" after C5, caught only at [[CORE679]]'s review). **Adding, naming or
renaming a CHECK on `contacts`, `tasks` or another audited CRM table**: `packages/storage-postgres/src/schema-audit.test.ts`
pins the D1 CHECK names (`d1CheckNames`) and, having no `.postgres.` infix, runs in the default gate; update its
expectations in the same change (it turned the gate red at both [[CORE679]] and [[CORE683]]).

## D1 migrations ([[CORE35]])

`packages/db` is the Postgres package. D1's schema lives in the open `@vibase/storage-d1`, as
`packages/storage-d1/migrations/NNNN_<name>.sql`: forward-only and wrangler-compatible. The chain starts at
`0001_genesis.sql` ([[CORE678]]): the whole schema as the 31 earlier files left it, generated from their catalogue,
and the control chain starts the same way at `control-migrations/0001_genesis.sql`. **Genesis is open (758.2): while there are no users a schema change edits `0001_genesis.sql` in place, with no numbered migration; `genesis-pin.test.ts` pins its hash, the edit re-pins it and adds a changeset; every instance is reinstalled, never upgraded, across a genesis change. The freeze ([[OPS681]]) returns by user ruling once there are users.** (Genesis was
also edited in place during milestone AA, decision 678.2.) **When there are numbered migrations again, each is frozen
from its first remote apply (`smoked1` counts), not only from a release:** wrangler tracks applied files by name, so an
edited file never re-runs where the old one is recorded, and that database silently keeps the old schema. Rewriting an
applied but unreleased file needs a user ruling and a revert of every database that applied it ([[CORE729]]: ruling
729.4 folded `0003` into `0002`, and `smoked1`'s CRM database was restored with Time Travel to before the old `0002`,
then re-migrated). Local tests apply the files to disposable Miniflare bindings
(`@vibase/storage-d1/test`); never point tooling at a remote database id. **History (no longer applies to genesis): an in-place genesis rename was proven by one
diff:** apply the rename map (old to new for every table, column, constraint and index) to `main`'s genesis and compare
it with the branch genesis byte for byte; an empty diff shows nothing else moved. Plain substring replacement is enough
only when each old name occurs nowhere else in the file (check first). The conventions test's `check_named` rule ties a
CHECK's name to its table's prefix, so a constraint left on the old prefix turns it red. [[CORE686]] kept the map and
script in its cycle folder (`genesis-rename-map.pl`, `check-genesis.sh`).
**Folding a numbered file into genesis is proven by one catalogue comparison, run before the old file is deleted:**
build A from the old chain (`git archive <base>`) and B from the new genesis alone, then compare sorted
`sqlite_master` rows and per-table `table_xinfo`, `foreign_key_list`, `index_list` (by name, without `seq`, which
follows creation order) and `index_xinfo`, plus any seeded rows; show one absence mutation per database reported as a
difference. The script is `genesis-equivalence.test.ts` in [[CORE758]]'s folder. A removed migration also makes any
unreleased changeset that says to apply it false: grep `.changeset/` in the same change.

- **Tenancy is the database** (spec D18). A singleton `deployment` row fixes the organisation id,
  `organizations.id` references it, and every tenant table's `organization_id` references
  `organizations`. A second organisation cannot be stored; `isolation.integration.d1.test.ts` proves it.
  D1 always enforces foreign keys, and `pragma foreign_keys = off` has no effect.
- **Value conventions:**
  - `STRICT` tables;
  - canonical lowercase UUID text;
  - timestamps as ISO-8601 UTC with milliseconds, checked with
    `coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', c) = c, 0)`;
  - booleans as checked 0/1;
  - JSON as `json_valid` text;
  - emails lowercase ASCII.
- **Measured D1 limits:**
  - LIKE/GLOB patterns are capped at **50 bytes**, so a long `GLOB` check fails at insert time;
  - a statement binds at most **100 parameters**;
  - a statement is at most 100 KB.
- **The D1 migration test is red before the migration exists.** `packages/storage-d1/src/schema.integration.test.ts`
  inspects `sqlite_master`/PRAGMA for FKs, constraints and behaviour; it no longer snapshots every table's columns and
  nullability (deleted by user ruling 666.33: they only restated the migrations). A new column is proven by a final-schema test (its default, its CHECK, its null). A
  migration that rewrites existing rows is tested over data (apply a prefix of the chain, seed rows, apply the step), as the rebuild guidance below says. `packages/storage-d1/src/schema-parity.integration.test.ts` and `packages/storage-postgres/src/schema-parity.integration.postgres.test.ts` (one per engine) tie the
  physical columns to `COLUMN_KINDS` in `@vibase/storage`, so a new column changes all three together. On contacts,
  companies, deals and tasks a column also changes the table's declaration (`packages/api/src/declarations/`):
  `drift.integration.d1.test.ts` fails on a column, type, nullability, foreign key or unique index the declaration
  does not state, in both directions ([[CORE554]]).
- **A schema change edits genesis while it is open** (above); once it is frozen, each implementation cycle adds one
  numbered file. Copy every constraint the Postgres table has: composite intra-org FKs, partial unique indexes,
  owner and tombstone CHECKs, the email CHECK `value = lower(value) AND value NOT GLOB '*[^ -~]*'`. Add the new
  tables to `clearD1`'s delete `order` (children first) in the same step, even a table no code writes yet: the miss
  stays silent until a child holds rows, then rest-order deletes hit the FK (`forms` and its child tables, added only
  by [[CHN424]] 424.9).
- **Add every new file to the manifest in the same change** ([[CORE61]] D2, D5). `MIGRATIONS` in
  `packages/storage-d1/src/migrations-manifest.ts` lists `{ name, sha256 }` in file order, and
  `migrations-manifest.test.ts` hashes the real files. It fails on an unlisted file, an entry with no file, a
  changed byte or a wrong order. **A committed numbered migration is immutable**: fix a mistake with a new file.
  Genesis is the exception while it is open (the rule above, [[CORE758]] D5): `genesis-pin.test.ts` in
  `@vibase/storage-d1` holds the two hashes apart from the manifests, so it fails on an edited genesis even when the
  manifest hash is updated with it, and its message says to re-pin and add the reinstall changeset.
  The Worker refuses work (`503 migrations_pending`) until wrangler's `d1_migrations` holds every name in the
  manifest, so an instance is migrated **before** the Worker is deployed to it (`ship-branch`).
  A new file also goes into the recorded wrangler output `packages/server-d1/scripts/fixtures/d1-execute-migrations.json`
  (read by `packages/server-d1/scripts/status-remote.test.ts`, which a coder running only the affected suites never
  runs: CHN406 missed it and lost a gate round). Before committing a migration, grep the repo for the previous
  migration's file name (`grep -rn '00NN_' packages`): every hit is a pin to update. A new column on an
  existing table also breaks record-shape pins outside the affected files ([[CORE318]] found five: storage-d1
  `schema.integration` column lists, the deals record key list, identity-definitions fill fields, the merge
  programs fixture row, the status fixture): grep for a distinctive existing column of the table and update every
  list that enumerates its columns before the gate finds them.
  Tests that count migrations derive the count from the manifest (`EXPECTED.length`, `EXPECTED.slice(0, -1)`),
  never a literal, so the next migration does not break them ([[CORE62]]).
  With one file per database, `slice(0, -1)` is an empty tracker, and those tests pass only because
  `readMigrationState` is a set difference that reads an empty tracker as `behind`, not `unknown`; keep it so
  ([[CORE758]] cycle 1, mutation M5 turned seven tests red).
- **`d1_migrations` is wrangler's table, never Vibase's.** The local harness doesn't create it, so its
  status is `unknown` and nothing is gated. Tests that need `current`, `behind` or `ahead` create it with
  `createMigrationTracker` and fill it with `recordMigrations`/`forgetMigrations` (`@vibase/storage-d1/test`).
  `clearD1` must never delete from it.
- **Custom object tables (`__c`) are not migrations: apply makes them match the schema file** ([[CORE315]] D11,
  [[CORE542]]), with the live schema as the only state (no definition rows). `packages/api/src/custom/apply.ts` is three
  parts: `readLiveSchema` (a D1 binding to a plain JSON snapshot: `sqlite_master` rows, then `pragma_table_info` per
  table, since D1 refuses the pragma in a join), the pure `planApply(objects, live)`, and `applySchemaFile` (violation
  reads first, then one batch; a refused plan runs nothing). A field's kind is read from its column's definition text,
  since kinds share storage types: each kind's DDL from `createTableStatements` carries its own mark (a length CHECK =
  text, `strftime(` CHECK = timestamp, `IN (0, 1)` = boolean, `REFERENCES` = reference, bare TEXT = enum, bare INTEGER =
  integer), and string literals are blanked before matching so a default cannot pose as a mark. **A change to a kind's
  DDL in `ddl.ts` changes what apply reads back**: keep the mark distinct and run `apply.integration.d1.test.ts`.
  SQLite cannot alter a column's default or drop a column an index names, so apply refuses a default change and a
  `unique` removal by name (spec D32); D1 caps a table at 100 columns (apply refuses past it; the validator caps an
  object at 90 fields). The live read is `liveSchemaFrom(rowReader)`: the same SQL runs on a binding (`readLiveSchema`)
  or remotely through `wrangler d1 execute --remote --json` (`server-d1/scripts/instance/schema-file.ts`, binds inlined
  as SQL literals so a table name stays data), and the statements run with `d1 execute --remote --file`, which needs no
  prompt under `CI=1` with a closed stdin ([[CORE543]] 543.12, 543.19). `redeploy --schema` plans before its
  question, runs the statements after the core migrations and before the deploy.
- **Extension fields: apply also adds `<name>__c` columns to contacts, companies, deals and tasks** ([[CORE315]] D7,
  D8, [[CORE555]]). The snapshot keeps the four apart from custom tables (`LiveSchema.builtins`, read by
  `LIVE_BUILTINS_SQL`): a built-in must never read as a custom object, or apply would archive it. On a built-in, apply's
  only DDL is `ADD COLUMN` of a `__c` column and `CREATE INDEX` on one; an undeclared `__c` column is archived and kept;
  required with no default is a nullable column (the API enforces it). **A core migration of those four tables must be
  additive** (D10): only their first `CREATE TABLE`, `ADD COLUMN`, `CREATE INDEX` and DML; no drop, rename or rebuild of
  them or of a table they reference `ON DELETE CASCADE`; no `__c` name in any migration.
  `packages/api/src/custom/migration-rule.test.ts` enforces it; a migration that truly needs a rebuild builds D10's
  schema-aware rebuild helper first (not built yet, 555.9).
- **`unit_assertion`** (in genesis) is machinery, not a resource: an always-empty table whose named CHECK
  `unit_assertion_holds` lets `assertStep` abort a D1 batch. The D1 runtime classifies that one constraint as
  drift, so never reuse the name.

### Two D1 databases: CRM and control plane ([[CORE259]])

The Worker binds `DB` (CRM data, `migrations/`) and `CONTROL_DB` (auth and other control-plane machinery,
`packages/storage-d1/control-migrations/NNNN_*.sql`, from `0001_genesis.sql`). Each directory has its own manifest
(`control-migrations-manifest.ts` mirrors `migrations-manifest.ts`, same rules) and its own `d1_migrations`
tracker inside its own database. No foreign key or trigger crosses them; they link by value.

- **Distinct `database_id` per binding, placeholders included.** Local wrangler and Miniflare key the SQLite
  file by `database_id`; two entries sharing one are silently one database (CORE259 review round 1). Prove
  separation on the real `wrangler.jsonc` (`getPlatformProxy`, write via `DB`, absent via `CONTROL_DB`;
  `packages/server-d1/src/wrangler-config.test.ts`), because harnesses that build their own Miniflare never see
  the config's ids.
- **A new control table moves the control pins:** its manifest entry and `control-migrations-manifest.test.ts`,
  the table list in `control-schema.integration.test.ts`, a per-table fixture in
  `control-conventions-refusals.integration.test.ts`, and the "Writes that emit no event" row in `api-routes` plus
  `AGENTS.md` invariant 5's list ([[CHN747]], the `connector_settings` table).
- **A CHECK that evaluates to NULL passes** (SQLite and Postgres alike). `(secret = 1 AND key_version >= 1) OR …`
  accepts `secret = 1` with a NULL `key_version`; spell out `key_version IS NOT NULL` in any clause meant to require
  a value, and give it a refusal test with the NULL ([[CHN747]] M15, 747.18).
- **The control gate refuses `unknown`** (no tracker = no tables), unlike the CRM gate. A test that needs a
  served control plane applies the files with their tracker: `applyControlMigrations` or
  `openLocalD1(..., { control })` (`@vibase/storage-d1/test`); locally, `wrangler d1 migrations apply CONTROL_DB --local`.
- **Control genesis begins with Better Auth's DDL** (`pnpm -C packages/auth schema:generate` prints it and writes nothing) and
  `packages/auth/src/schema.test.ts` compares the head of the file with it, then `CONTROL_DEPLOYMENT_DDL`; that test splits on
  `;`, so a header comment must contain none. While genesis is open (the rule under "D1 migrations" above), a Better Auth DDL change edits the head of control genesis.
- **Tooling maps each database by its `binding`, never by position** ([[OPS260]]): `DB` → `migrations/`,
  `CONTROL_DB` → `control-migrations/`, each with its own `database_id` and `migrations_dir`
  (`packages/release/src/check-config.ts`). `db:migrate:remote` applies control first and stops on its failure;
  control is "current" only when applied = shipped exactly (unknown and ahead are not). The control plane is required in
  every auth mode ([[CORE326]]): `db:migrate:remote`, `db:status:remote`, `deploy:remote` and `bootstrap --remote` refuse an env
  whose config has no `CONTROL_DB` entry before any wrangler call, naming `setup:remote --env <name>` (`requireControlTarget`).
  The instance commands (`vibase-server status`/`upgrade`, `packages/server-d1/scripts/instance/`) take the control
  database's name and id only from the settings' `control_d1`, never derived from the env ([[OPS275]]); settings
  without `control_d1` are refused in every auth mode, `setup` aside, which records it ([[CORE326]] P5).
- **"No tracker" differs by database and by reader** ([[OPS275]] D-b): for status and upgrade, a control database with no
  `d1_migrations` table is `behind` with every control migration pending (a new instance before its first migrate); the
  Worker's runtime control gate refuses it as `unknown`; the CRM no-tracker case is `unknown` in both.
- **Check a generated wrangler config with wrangler's own reader** (`unstable_readConfig` from `wrangler` on the written
  file, `packages/server-d1/scripts/instance/config.test.ts`), not only the object the generator returned ([[OPS275]]).
  A copy of the repo's `wrangler.jsonc` that an editor rewrote must sit **next to the original** (a unique name in
  `packages/server-d1`, removed in `finally`): wrangler resolves `migrations_dir` relative to the config file, so a copy
  in a temp directory cannot show that `CONTROL_DB` points at the shipped `control-migrations/`
  (`packages/server-d1/scripts/setup-control-config.test.ts`, [[OPS279]]).
- **Setup gives every instance its control database** ([[OPS279]], [[CORE259]] P4): both front-ends derive
  `vb-control-<env>` (or take the record / `--control-d1-name`), adopt a D1 of that name, migrate control before CRM
  inside the one `migrate` step, and write the control marker after the CRM `deployment` row, also on an instance
  bootstrapped before the control plane existed. `bootstrap` (local and `--remote`) writes it in every auth mode and refuses, before writing either database, an env
  that binds no `CONTROL_DB` ([[CORE326]] P6).
- **Setup on Better Auth** ([[OPS249]]): a new instance defaults to `better-auth`; a recorded one runs with its
  recorded `AUTH_PROVIDER` (absent = `none`), and a differing `--auth` is refused before any step. The bootstrap step
  reads the owner state first (CRM `memberships`, control `invitations`, `setup/commands.ts`) and passes `ownerEmail`
  to `bootstrapD1` only when there is neither an owner nor a live owner invitation, so a re-run never re-issues the
  link. `AUTH_SECRET` goes to the instance's secrets file before the put, so a failed put loses nothing.
- **A "create if missing" path for a secrets file checks git's ignore rule itself** ([[OPS249]] review): the env-file
  probe returns `missing` before it runs `git check-ignore`, so a writer that creates the file must run the check
  before writing (`appendEnvFileVar` in `scripts/setup/env-file.ts`). Prove it against a real `git init` repository;
  the setup kit's fake world has no notion of ignore.
- **Dropping or moving a table: grep every package for its name** (sources, tests, fixtures), not only the package
  that owns the migration. CRM `0019` (drop `auth_*`) broke `packages/server-d1/src/auth-routing.test.ts`, which the
  charter's watch list missed and only the full gate found ([[OPS260]]). Grep `scripts/` too: `smoke:worker` is not
  in the gate, so its check 25d (reading the dropped CRM `auth_jwks`) stayed broken on `main` until [[CORE244]] needed
  the smoke; a cycle that drops a table runs `pnpm -C packages/server-d1 smoke:worker` on the base and on the branch
  before review, and reads the last line: `all checks ok` with exit 0 is a pass, an abort is not ([[CORE329]]; the smoke
  passes on `main` since [[CORE762]]). Besides genesis (re-pinned in `genesis-pin.test.ts`), a CRM table lives in
  `StorageDatabase` and `COLUMN_KINDS` in `@vibase/storage` (they move together: restoring one alone breaks unrelated
  files), `HIDDEN_TABLES` in `packages/api/src/schema/catalog.ts` if it was hidden, and the table lists of the test kits
  and schema suites ([[CORE763]]).
- **Drop children before parents on D1.** D1 enforces foreign keys during `DROP TABLE` (it is an implicit
  `DELETE`), and `pragma foreign_keys = off` is ignored, so dropping a referenced table that holds rows fails
  `FOREIGN KEY constraint failed`. Order the drops leaf first and prove it over seeded rows in every table, with
  the parent-first order as the absence mutation ([[CORE329]]). A dropped
  table's triggers go with it; remove them from any schema suite that lists triggers.
- Adding a binding means updating every harness that composes the Worker (storage-d1 test support, the server
  kit, the auth harness, `smoke:worker`) and every test that composes `better-auth` without it, which otherwise
  fails with the same `500` as the fail-closed refusal: assert the log line naming the cause.

### FTS5 search indexes in D1 ([[CORE194]])

- **Shape:** standalone `CREATE VIRTUAL TABLE <table>_search USING fts5(id UNINDEXED, <fields>, tokenize = 'trigram')`, kept
  only by `AFTER INSERT` / `AFTER UPDATE OF <indexed cols>, deleted_at` / `AFTER DELETE` triggers, populated from live rows in the
  same migration. Never `content=` (external content keys on `rowid`, which SQLite may renumber in a table with a text primary key).
- **Narrow the update trigger to the indexed columns and `deleted_at`.** Removing an entry by its `UNINDEXED` id scans the whole
  index (`rows_read` about the index's row count, measured in `packages/server-d1/src/measured-limits.test.ts`); a bare `AFTER
  UPDATE` charges that scan to every status or timestamp update. The generic update sets only patched columns, so `UPDATE OF` works.
- **Each FTS5 table brings five shadow tables** (`_data`, `_idx`, `_content`, `_docsize`, `_config`) that are `type = 'table'` in
  `sqlite_master` and may not be written. `clearD1` empties the virtual table by name and skips its shadows; `schema.get` hides both
  through `pragma_table_list` (`type in ('virtual','shadow')`), which works on remote D1 too. A test that lists every table or every
  trigger must account for them.
- **`wrangler d1 export` refuses a database holding FTS5 tables** (`cannot export databases with Virtual Tables (fts5)`); a plain
  table exports with `--table`. Time Travel is the backup: `wrangler d1 time-travel info <database name> --env <env> --json`
  prints `{"bookmark": "..."}` (read-only, confirmed on `smoked1` by [[OPS365]]); a tool that restores two databases
  (CRM and control) reads one bookmark per database name before its first row read. Restoring is
  `wrangler d1 time-travel restore <name> --env <env> --bookmark=<b> --json`: without `--json` it prompts, and the
  prompt defaults to no, so an unattended run does nothing; record `time-travel info`'s bookmark first as the undo
  point ([[CORE729]]).
- **Remote D1 refuses what local Miniflare accepts:** a compound `SELECT` of six `UNION ALL` terms (`too many terms in
  compound SELECT`, code 7500) and `pragma_table_info(...)` in a `wrangler d1 execute --remote` query (`SQLITE_AUTH`).
  Run every query a remote runbook names read-only on the instance before the run that depends on it ([[CORE729]]
  E2E runs 1 and 2).
- **A script that replays a prefix of the chain** pins the cut-off by name and applies every later file, so a new migration does
  not leave the database `behind`; none exists since [[CORE678]] (one genesis file).

## Neon notes

- Extensions available: `pgcrypto`, `citext`, `pg_uuidv7`.
- Compute may be suspended (cold start); the serverless driver wakes it gracefully.
