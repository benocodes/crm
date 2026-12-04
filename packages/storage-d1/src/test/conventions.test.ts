import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from '../binding.js'
import {
  canonicalId,
  canonicalLength,
  canonicalTimestamp,
  checkConventions,
  checkOrder,
  type ConventionExemption,
  openLocalD1,
  readCatalogue,
  type LocalD1,
} from './index.js'

// The checker is proven rule by rule on small real tables in a local D1 (so the catalogue rows are SQLite's, not hand-built):
// one violating table per case, expecting exactly the rules and objects named ([[CORE679]] D1).

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['CONV'], { migrate: false })
  d1 = local.bindings.CONV!
})
afterAll(() => local.dispose())

const id = (t: string, c: string) => `CONSTRAINT ${t}_${c}_uuid CHECK (${canonicalId(c)})`
const ts = (t: string, c: string, nullable = false) =>
  `CONSTRAINT ${t}_${c}_timestamp CHECK (${canonicalTimestamp(c, nullable)})`
/** A clean table `t` with an id and a timestamp; `extra` adds columns or constraints. */
const base = (t: string, extra = '') =>
  `CREATE TABLE ${t} (
  id TEXT PRIMARY KEY NOT NULL ${id(t, 'id')},
  created_at TEXT NOT NULL ${ts(t, 'created_at')}${extra ? `,\n  ${extra}` : ''}
) STRICT`
/** The same with an organisation id (no key): C9 refuses it in both databases, but for the marker table. */
const orgBase = (t: string, extra = '') =>
  `CREATE TABLE ${t} (
  id TEXT PRIMARY KEY NOT NULL ${id(t, 'id')},
  organization_id TEXT NOT NULL ${id(t, 'organization_id')},
  created_at TEXT NOT NULL ${ts(t, 'created_at')}${extra ? `,\n  ${extra}` : ''}
) STRICT`

const providerId: ConventionExemption = { database: 'crm', table: 't', column: 'ext_id', reason: 'a provider id' }

type Case = {
  name: string
  sql: string[]
  drop: string[]
  expect: string[]
  exemptions?: ConventionExemption[]
  /** Default 'crm'. */
  database?: 'crm' | 'control'
}

const cases: Case[] = [
  { name: 'a clean table', sql: [base('t')], drop: ['t'], expect: [] },
  // C9 org_free_keys ([[CORE798]], [[CORE799]] 799.4, [[CORE803]] 803.4)
  {
    name: 'C9 a CRM table with an organization_id column',
    sql: [orgBase('t')],
    drop: ['t'],
    expect: ['org_free_keys t.organization_id'],
  },
  {
    name: 'C9 an index that leads with organization_id',
    sql: [orgBase('t'), 'CREATE INDEX idx_t_org ON t (organization_id, created_at)'],
    drop: ['t'],
    expect: ['org_free_keys idx_t_org', 'org_free_keys t.organization_id'],
  },
  {
    name: 'C9 a unique constraint that names organization_id',
    sql: [orgBase('t', 'UNIQUE (organization_id, created_at)')],
    drop: ['t'],
    expect: ['org_free_keys t', 'org_free_keys t.organization_id'],
  },
  {
    name: 'C9 a key onto organizations',
    sql: [
      `CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL ${id('organizations', 'id')}) STRICT`,
      base('t', `org_id TEXT NOT NULL REFERENCES organizations (id)`),
    ],
    drop: ['t', 'organizations'],
    expect: ['org_free_keys t'],
  },
  {
    name: 'C9 an index name that says organization',
    sql: [base('t', 'a TEXT'), 'CREATE INDEX idx_t_organization_status ON t (a)'],
    drop: ['t'],
    expect: ['org_free_keys idx_t_organization_status'],
  },
  {
    name: 'C9 allows deployment with the column, the marker key organizations.id -> deployment, and plain indexes',
    sql: [
      `CREATE TABLE deployment (singleton INTEGER PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL UNIQUE ${id('deployment', 'organization_id')}) STRICT`,
      `CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL REFERENCES deployment (organization_id), created_at TEXT NOT NULL ${ts('organizations', 'created_at')}) STRICT`,
      'CREATE INDEX idx_organizations_created_at ON organizations (created_at)',
    ],
    drop: ['organizations', 'deployment'],
    expect: [],
  },
  {
    name: 'C9 control: a control table with an organization_id column',
    database: 'control',
    sql: [orgBase('t')],
    drop: ['t'],
    expect: ['org_free_keys t.organization_id'],
  },
  {
    name: 'C9 control: the old (organization_id, id) unique index',
    database: 'control',
    sql: [orgBase('p'), 'CREATE UNIQUE INDEX idx_p_organization_id_id ON p (organization_id, id)'],
    drop: ['p'],
    expect: [
      'org_free_keys idx_p_organization_id_id',
      'org_free_keys idx_p_organization_id_id',
      'org_free_keys p.organization_id',
    ],
  },
  {
    name: 'C9 control: an index name that says organization',
    database: 'control',
    sql: [base('t', 'a TEXT'), 'CREATE INDEX idx_t_organization_status ON t (a)'],
    drop: ['t'],
    expect: ['org_free_keys idx_t_organization_status'],
  },
  {
    name: 'C9 control allows control_deployment with the column and nothing else',
    database: 'control',
    sql: [
      `CREATE TABLE control_deployment (singleton INTEGER PRIMARY KEY NOT NULL, organization_id TEXT NOT NULL ${id('control_deployment', 'organization_id')}) STRICT`,
    ],
    drop: ['control_deployment'],
    expect: [],
  },
  // C1 id_check
  {
    name: 'C1 no check',
    sql: [`CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL) STRICT`],
    drop: ['t'],
    expect: ['id_check t.id'],
  },
  {
    name: 'C1 check plus key',
    sql: [base('p'), base('t', `parent_id TEXT NOT NULL REFERENCES p (id) ${id('t', 'parent_id')}`)],
    drop: ['t', 'p'],
    expect: ['id_check t.parent_id'],
  },
  {
    name: 'C1 key onto an unchecked column',
    sql: [`CREATE TABLE p (id TEXT PRIMARY KEY NOT NULL) STRICT`, base('t', 'p_id TEXT NOT NULL REFERENCES p (id)')],
    drop: ['t', 'p'],
    expect: ['id_check p.id', 'id_check t.p_id'],
  },
  {
    name: 'C1 short-form check',
    sql: [
      `CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL CONSTRAINT t_id_uuid CHECK (length(id) = 36 AND id NOT GLOB '*[^0-9a-f-]*')) STRICT`,
    ],
    drop: ['t'],
    expect: ['id_check t.id', 'check_named t_id_uuid'],
  },
  {
    name: 'C1 wrong text under a _uuid name',
    sql: [
      `CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL CONSTRAINT t_id_uuid CHECK (length(id) = 36 AND id <> '')) STRICT`,
    ],
    drop: ['t'],
    expect: ['id_check t.id', 'check_named t_id_uuid'],
  },
  {
    name: 'C1 nullable column with the non-nullable form',
    sql: [base('t', `ref_id TEXT ${id('t', 'ref_id')}`)],
    drop: ['t'],
    expect: ['id_check t.ref_id', 'check_named t_ref_id_uuid'],
  },
  {
    name: 'C1 nullable canonical form is clean',
    sql: [base('t', `ref_id TEXT CONSTRAINT t_ref_id_uuid CHECK (${canonicalId('ref_id', true)})`)],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C1 a key onto a key onto a checked column is clean',
    sql: [
      base('p'),
      base('q', 'p_id TEXT NOT NULL REFERENCES p (id)'),
      base('t', 'q_id TEXT NOT NULL REFERENCES q (id)'),
    ],
    drop: ['t', 'q', 'p'],
    expect: [],
  },
  // C2 timestamp_check
  { name: 'C2 missing', sql: [base('t', 'made_at TEXT NOT NULL')], drop: ['t'], expect: ['timestamp_check t.made_at'] },
  {
    name: 'C2 wrong name',
    sql: [base('t', `made_at TEXT NOT NULL CONSTRAINT t_made_at_ts CHECK (${canonicalTimestamp('made_at')})`)],
    drop: ['t'],
    expect: ['timestamp_check t.made_at'],
  },
  {
    name: 'C2 non-TEXT',
    sql: [base('t', `made_at INTEGER NOT NULL ${ts('t', 'made_at')}`)],
    drop: ['t'],
    expect: ['timestamp_check t.made_at'],
  },
  {
    name: 'C2 nullable column with the non-nullable form',
    sql: [base('t', `made_at TEXT ${ts('t', 'made_at')}`)],
    drop: ['t'],
    expect: ['timestamp_check t.made_at', 'check_named t_made_at_timestamp'],
  },
  {
    name: 'C2 a _until column is a timestamp too',
    sql: [base('t', 'lease_until TEXT')],
    drop: ['t'],
    expect: ['timestamp_check t.lease_until'],
  },
  // C3 check_named
  {
    name: 'C3 unnamed',
    sql: [base('t', "status TEXT CHECK (status IN ('a', 'b'))")],
    drop: ['t'],
    expect: ['check_named t.status'],
  },
  {
    name: 'C3 name not starting with the table',
    sql: [base('t', "status TEXT CONSTRAINT x_status CHECK (status IN ('a', 'b'))")],
    drop: ['t'],
    expect: ['check_named x_status'],
  },
  {
    name: 'C3 duplicate name',
    sql: [
      base('t', 'a INTEGER CONSTRAINT t_x_k CHECK (a > 0)'),
      base('t_x', 'b INTEGER CONSTRAINT t_x_k CHECK (b > 0)'),
    ],
    drop: ['t_x', 't'],
    expect: ['check_named t_x_k'],
  },
  {
    name: 'C3 _timestamp borrowed for another column',
    sql: [
      base(
        't',
        `updated_at TEXT NOT NULL ${ts('t', 'updated_at')},\n  made_at TEXT NOT NULL CONSTRAINT t_updated_at_timestamp2 CHECK (${canonicalTimestamp('made_at')}),\n  CONSTRAINT t_other_timestamp CHECK (made_at > '')`,
      ),
    ],
    drop: ['t'],
    expect: ['check_named t_other_timestamp', 'timestamp_check t.made_at'],
  },
  {
    name: 'C3 multi-column CHECK on a column',
    sql: [base('t', 'lo INTEGER, hi INTEGER CONSTRAINT t_hi CHECK (hi >= lo)')],
    drop: ['t'],
    expect: ['check_named t_hi'],
  },
  {
    name: 'C3 an admitted added-column CHECK is clean on its own database (CORE135 D20)',
    sql: [
      base(
        'interactions',
        "origin TEXT, deleted_at TEXT CONSTRAINT interactions_deleted_at_timestamp CHECK (deleted_at IS NULL OR (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', deleted_at) = deleted_at, 0))) CONSTRAINT interactions_captured_not_deleted CHECK (origin = 'logged' OR deleted_at IS NULL)",
      ),
    ],
    drop: ['interactions'],
    expect: [],
  },
  {
    name: 'C3 a multi-column column CHECK on that table under another name is still refused',
    sql: [
      base(
        'interactions',
        "origin TEXT, note TEXT CONSTRAINT interactions_other CHECK (origin = 'logged' OR note IS NULL)",
      ),
    ],
    drop: ['interactions'],
    expect: ['check_named interactions_other'],
  },
  {
    name: 'C3 a multi-column table constraint is clean',
    sql: [base('t', 'lo INTEGER, hi INTEGER, CONSTRAINT t_range CHECK (hi >= lo)')],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C3 _length with a canonical shape is clean (both forms)',
    sql: [
      base(
        't',
        `name TEXT NOT NULL CONSTRAINT t_name_length CHECK (${canonicalLength('name', 500, 1)}), note TEXT CONSTRAINT t_note_length CHECK (${canonicalLength('note', 10000, undefined, true)})`,
      ),
    ],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C3 _length with another shape',
    sql: [base('t', 'name TEXT NOT NULL CONSTRAINT t_name_length CHECK (length(name) > 0)')],
    drop: ['t'],
    expect: ['check_named t_name_length'],
  },
  // C6 index_named
  {
    name: 'C6',
    sql: [base('t'), 'CREATE INDEX ix_t_org ON t (created_at)'],
    drop: ['t'],
    expect: ['index_named ix_t_org'],
  },
  // C7 strict
  {
    name: 'C7',
    sql: [`CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL ${id('t', 'id')})`],
    drop: ['t'],
    expect: ['strict t'],
  },
  // C8 keyword_case
  {
    name: 'C8 a lower-case keyword',
    sql: [base('t', 'a TEXT'), 'CREATE INDEX idx_t_a ON t (a) where a is not null'],
    drop: ['t'],
    expect: ['keyword_case idx_t_a'],
  },
  {
    name: 'C8 a lower-case word inside a string literal and a quoted identifier is not reported',
    sql: [
      base('t', `"before" TEXT, status TEXT CONSTRAINT t_status CHECK (status IN ('not null and or', 'create table'))`),
    ],
    drop: ['t'],
    expect: [],
  },
  // D3 exclusions
  {
    name: 'D3 an auth_ table is outside the rules',
    sql: ['CREATE TABLE auth_user (id text primary key not null, "createdAt" date not null)'],
    drop: ['auth_user'],
    expect: [],
  },
  {
    name: 'D3 an FTS5 table with its shadow tables is outside the rules',
    sql: [
      base('t', 'title TEXT'),
      "CREATE VIRTUAL TABLE t_search USING fts5(id UNINDEXED, title, tokenize = 'trigram')",
    ],
    drop: ['t_search', 't'],
    expect: [],
  },
  // D11 exemptions
  {
    name: 'an exempted column is not reported',
    sql: [base('t', 'ext_id TEXT NOT NULL, seen_at TEXT NOT NULL')],
    drop: ['t'],
    exemptions: [providerId, { database: 'crm', table: 't', column: 'seen_at', reason: 'a provider time' }],
    expect: [],
  },
  {
    name: 'an unexempted provider id is reported',
    sql: [base('t', 'ext_id TEXT NOT NULL')],
    drop: ['t'],
    exemptions: [],
    expect: ['id_check t.ext_id'],
  },
  {
    name: 'exemption_stale: a column that does not exist',
    sql: [base('t')],
    drop: ['t'],
    exemptions: [{ database: 'crm', table: 't', column: 'nope', reason: 'gone' }],
    expect: ['exemption_stale t.nope'],
  },
  {
    name: 'exemption_stale: a table that does not exist',
    sql: [base('t')],
    drop: ['t'],
    exemptions: [{ database: 'crm', table: 'gone', column: 'x_id', reason: 'gone' }],
    expect: ['exemption_stale gone.x_id'],
  },
  // C10 view_admitted ([[CORE805]] D14, 805.4): the one view is `record_links`; a view of any other name is refused.
  {
    name: 'C10 a view of another name is refused',
    sql: [base('t'), 'CREATE VIEW t_links AS SELECT id FROM t'],
    drop: ['view:t_links', 't'],
    expect: ['view_admitted t_links'],
  },
  {
    name: 'C10 record_links is admitted',
    sql: [base('t'), 'CREATE VIEW record_links AS SELECT id FROM t'],
    drop: ['view:record_links', 't'],
    expect: [],
  },
  {
    name: "another database's entry is not stale here",
    sql: [base('t')],
    drop: ['t'],
    exemptions: [{ database: 'control', table: 'gone', column: 'x_id', reason: 'other database' }],
    expect: [],
  },
]

describe('the conventions checker, one violating table per rule', () => {
  it.each(cases)('$name', async (c) => {
    for (const s of c.sql) await d1.prepare(s).run()
    try {
      const problems = checkConventions(await readCatalogue(d1), c.exemptions ?? [], c.database ?? 'crm')
      expect(problems.map((p) => `${p.rule} ${p.object}`).sort()).toEqual([...c.expect].sort())
    } finally {
      for (const t of c.drop) {
        // `t_search` is virtual: its shadow tables go with it.
        if (t.startsWith('view:')) await d1.prepare(`DROP VIEW IF EXISTS ${t.slice(5)}`).run()
        else await d1.prepare(`DROP TABLE IF EXISTS ${t}`).run()
      }
    }
  })
})

// C11 column_order and C12 table_order ([[CORE796]] D27, [[CORE820]]): proven on small real tables in the same local D1, one violation per case.
// The object of a problem is the table (C11) or `table -> referenced` / the index, trigger or search table (C12).
type OrderCase = {
  name: string
  sql: string[]
  drop: string[]
  expect: string[]
  database?: 'crm' | 'control'
}
const TS = (c: string) => `${c} TEXT NOT NULL`
const orderCases: OrderCase[] = [
  {
    name: 'a clean table: key, own columns, bookkeeping tail',
    sql: [
      `CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, name TEXT, additional_props TEXT, created_by TEXT, ${TS('created_at')}, ${TS('updated_at')}, updated_by TEXT, deleted_at TEXT, CHECK (name <> ''), FOREIGN KEY (created_by) REFERENCES t (id), UNIQUE (name)) STRICT`,
    ],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C11 events-shaped key head: seq, id',
    sql: [
      'CREATE TABLE t (seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, id TEXT NOT NULL UNIQUE, type TEXT, created_at TEXT) STRICT',
    ],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C11 a composite key leads the columns',
    sql: [
      'CREATE TABLE t (connector TEXT NOT NULL, name TEXT NOT NULL, value TEXT, updated_at TEXT, updated_by TEXT, PRIMARY KEY (connector, name)) STRICT',
    ],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C11 a table with no key still ends in its bookkeeping',
    sql: ['CREATE TABLE t (ok INTEGER NOT NULL, created_at TEXT) STRICT'],
    drop: ['t'],
    expect: [],
  },
  {
    name: 'C11 an own column before the key',
    sql: ['CREATE TABLE t (name TEXT, id TEXT PRIMARY KEY NOT NULL) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 id does not follow seq',
    sql: ['CREATE TABLE t (seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, type TEXT, id TEXT NOT NULL UNIQUE) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 a column after the bookkeeping tail',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, created_at TEXT, name TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 created_by before the own columns',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, created_by TEXT, name TEXT, created_at TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 bookkeeping in the wrong order (created_at before created_by)',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, created_at TEXT, created_by TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 additional_props after deleted_at',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, deleted_at TEXT, additional_props TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 updated_by before updated_at',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, updated_by TEXT, updated_at TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 a foreign key before a check',
    sql: [
      'CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, p TEXT, FOREIGN KEY (p) REFERENCES t (id), CHECK (p <> id)) STRICT',
    ],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 a unique before a foreign key',
    sql: [
      'CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, p TEXT, UNIQUE (p), FOREIGN KEY (p) REFERENCES t (id)) STRICT',
    ],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 a unique before a check',
    sql: [
      'CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, p TEXT, CONSTRAINT t_u UNIQUE (p), CONSTRAINT t_c CHECK (p <> id)) STRICT',
    ],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 the control database is held to it too',
    database: 'control',
    sql: ['CREATE TABLE t (id TEXT PRIMARY KEY NOT NULL, created_at TEXT, name TEXT) STRICT'],
    drop: ['t'],
    expect: ['column_order t'],
  },
  {
    name: 'C11 the Better Auth block is outside the rule',
    database: 'control',
    sql: ['CREATE TABLE auth_t (created_at TEXT, id TEXT PRIMARY KEY NOT NULL) STRICT'],
    drop: ['auth_t'],
    expect: [],
  },
  // C12
  {
    name: 'C12 each table after what it references',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL) STRICT',
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL, a_id TEXT REFERENCES a (id)) STRICT',
      'CREATE INDEX idx_b_a ON b (a_id)',
      'CREATE TABLE c (id TEXT PRIMARY KEY NOT NULL, c_id TEXT REFERENCES c (id)) STRICT',
    ],
    drop: ['c', 'b', 'a'],
    expect: [],
  },
  {
    name: 'C12 a table before the one it references',
    sql: [
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL, a_id TEXT REFERENCES a (id)) STRICT',
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL) STRICT',
    ],
    drop: ['b', 'a'],
    expect: ['table_order b -> a'],
  },
  {
    name: 'C12 a composite key onto a later table',
    sql: [
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL, x TEXT, y TEXT, FOREIGN KEY (x, y) REFERENCES a (x, y)) STRICT',
      'CREATE TABLE a (x TEXT, y TEXT, PRIMARY KEY (x, y)) STRICT',
    ],
    drop: ['b', 'a'],
    expect: ['table_order b -> a'],
  },
  {
    name: 'C12 an index below the next table',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL, v TEXT) STRICT',
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL) STRICT',
      'CREATE INDEX idx_a_v ON a (v)',
    ],
    drop: ['b', 'a'],
    expect: ['table_order idx_a_v'],
  },
  {
    name: 'C12 a trigger below the next table',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL) STRICT',
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL) STRICT',
      "CREATE TRIGGER a_append_only BEFORE UPDATE ON a BEGIN SELECT RAISE(ABORT, 'append_only'); END",
    ],
    drop: ['b', 'a'],
    expect: ['table_order a_append_only'],
  },
  {
    name: 'C12 an index and a trigger directly after their table',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL, v TEXT) STRICT',
      'CREATE INDEX idx_a_v ON a (v)',
      "CREATE TRIGGER a_append_only BEFORE UPDATE ON a BEGIN SELECT RAISE(ABORT, 'append_only'); END",
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL) STRICT',
    ],
    drop: ['b', 'a'],
    expect: [],
  },
  {
    name: 'C12 a search table below the next table, and its shadow tables are not base tables',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL, name TEXT) STRICT',
      'CREATE VIRTUAL TABLE a_search USING fts5(id UNINDEXED, name)',
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL) STRICT',
    ],
    drop: ['b', 'a_search', 'a'],
    expect: [],
  },
  {
    name: 'C12 a search table created after the next table',
    sql: [
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL, name TEXT) STRICT',
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL) STRICT',
      'CREATE VIRTUAL TABLE a_search USING fts5(id UNINDEXED, name)',
    ],
    drop: ['a_search', 'b', 'a'],
    expect: ['table_order a_search'],
  },
  {
    name: 'C12 a search table before its table',
    sql: [
      'CREATE VIRTUAL TABLE a_search USING fts5(id UNINDEXED, name)',
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL, name TEXT) STRICT',
    ],
    drop: ['a', 'a_search'],
    expect: ['table_order a_search'],
  },
  {
    name: 'C12 control database: held too',
    database: 'control',
    sql: [
      'CREATE TABLE b (id TEXT PRIMARY KEY NOT NULL, a_id TEXT REFERENCES a (id)) STRICT',
      'CREATE TABLE a (id TEXT PRIMARY KEY NOT NULL) STRICT',
    ],
    drop: ['b', 'a'],
    expect: ['table_order b -> a'],
  },
]

describe('C11 column_order and C12 table_order, one violating table per case', () => {
  it.each(orderCases)('$name', async (c) => {
    for (const s of c.sql) await d1.prepare(s).run()
    try {
      const problems = checkOrder(await readCatalogue(d1), c.database ?? 'crm')
      expect(problems.map((p) => `${p.rule} ${p.object}`).sort()).toEqual([...c.expect].sort())
    } finally {
      for (const t of c.drop) await d1.prepare(`DROP TABLE IF EXISTS ${t}`).run()
    }
  })
})
