import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { queryContext } from '@vibase/storage'
import { openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import {
  compileCondition,
  matchCondition,
  parseCondition,
  type ColumnFilterSpec,
  type Condition,
  type FilterKind,
} from './column-filters.js'

// [[API1032]] D6: `matchCondition` is the in-memory twin of `compileCondition`, and D1 is the oracle. One scratch table per column kind holds the values below (null
// among them); every operator the kind offers, bare and under `not.`, is run through the compiled D1 query and through `matchCondition` over the same values, and the two
// must keep the same rows. A NOCASE text column has its own table (`NOCASE_COLUMNS` fold ASCII case under eq/neq/comparisons/in, never under like/glob).
interface Case {
  readonly table: string
  readonly kind: FilterKind
  readonly spec: ColumnFilterSpec
  readonly sqlType: string
  /** The stored values, as the image carries them (a boolean is a JSON boolean; the table stores 0/1). */
  readonly values: readonly unknown[]
  /** Raw condition strings without `not.`; each is also run as `not.<raw>`. */
  readonly conditions: readonly string[]
}

const UUIDS = [
  '0190b2c4-0000-7000-8000-000000000001',
  '0190b2c4-0000-7000-8000-00000000000a',
  '0190b2c4-0000-7000-8000-0000000000ff',
]
const TEXTS = [
  'alpha',
  'Alpha',
  'ALPHA',
  'beta',
  'Beta',
  'a_b',
  'a%b',
  'aXb',
  'a?b',
  'al[p]ha',
  'AB*',
  'ab*',
  '',
  'é',
  'É',
  'z',
  '～',
  '😀',
  'line\nbreak',
  null,
]
const TIMESTAMPS = [
  '2025-12-31T23:59:59.999Z',
  '2026-01-01T00:00:00.000Z',
  '2026-01-01T12:00:00.000Z',
  '2026-02-01T00:00:00.000Z',
  '2026-02-01T00:00:00.001Z',
  null,
]
const TEXT_CONDITIONS = [
  'eq.alpha',
  'eq.ALPHA',
  'eq.é',
  'neq.alpha',
  'neq.BETA',
  'gt.alpha',
  'gt.Beta',
  'gte.alpha',
  'lt.beta',
  'lte.Beta',
  'gt.z',
  'gt.～',
  'lt.～',
  'in.(alpha,Beta)',
  'in.(ALPHA)',
  'in.(é)',
  'like.a*',
  'like.A*',
  'like.*ha',
  'like.a?b',
  'like.a_b',
  'like.a%b',
  'like.al[p]ha',
  'like.AB\\*',
  'like.*',
  'like.line*break',
  'like.line?break',
  'ilike.A*',
  'ilike.*A_B*',
  'ilike.a%b',
  'ilike.a?b',
  'ilike.AL[P]HA',
  'ilike.É*',
  'ilike.é*',
  'ilike.*',
  'ilike.line*BREAK',
  'is.null',
]
const nullable = (kind: FilterKind, extra: Partial<ColumnFilterSpec> = {}): ColumnFilterSpec => ({
  kind,
  nullable: true,
  ...extra,
})

const CASES: readonly Case[] = [
  {
    table: 't_uuid',
    kind: 'uuid',
    spec: nullable('uuid'),
    sqlType: 'TEXT',
    values: [...UUIDS, null],
    conditions: [
      `eq.${UUIDS[0]}`,
      `eq.${UUIDS[1]!.toUpperCase()}`,
      `neq.${UUIDS[0]}`,
      `in.(${UUIDS[0]},${UUIDS[2]})`,
      `in.(${UUIDS[1]!.toUpperCase()})`,
      'is.null',
    ],
  },
  {
    table: 't_text',
    kind: 'text',
    spec: nullable('text'),
    sqlType: 'TEXT',
    values: TEXTS,
    conditions: TEXT_CONDITIONS,
  },
  {
    table: 't_nocase',
    kind: 'text',
    spec: nullable('text', { collation: 'nocase' }),
    sqlType: 'TEXT COLLATE NOCASE',
    values: TEXTS,
    conditions: TEXT_CONDITIONS,
  },
  {
    table: 't_integer',
    kind: 'integer',
    spec: nullable('integer'),
    sqlType: 'INTEGER',
    values: [-5, 0, 5, 10, 9007199254740991, null],
    conditions: [
      'eq.5',
      'eq.-5',
      'neq.5',
      'gt.0',
      'gte.0',
      'lt.5',
      'lte.-5',
      'gt.9007199254740990',
      'in.(0,5,99)',
      'in.(-5)',
      'is.null',
    ],
  },
  {
    table: 't_timestamp',
    kind: 'timestamp',
    spec: nullable('timestamp'),
    sqlType: 'TEXT',
    values: TIMESTAMPS,
    conditions: [
      'eq.2026-01-01',
      'eq.2026-01-01T02:00:00+02:00',
      'neq.2026-01-01',
      'gt.2026-01-01',
      'gte.2026-01-01',
      'lt.2026-02-01',
      'lte.2026-02-01T00:00:00Z',
      'gt.2026-02-01T00:00:00.000Z',
      'in.(2026-01-01,2026-02-01)',
      'is.null',
    ],
  },
  {
    table: 't_boolean',
    kind: 'boolean',
    spec: nullable('boolean'),
    sqlType: 'INTEGER',
    values: [true, false, null],
    conditions: ['eq.true', 'eq.false', 'neq.true', 'neq.false', 'is.true', 'is.false', 'is.null'],
  },
]

let local: LocalD1
beforeAll(async () => {
  local = await openLocalD1(['DB'], { migrate: false })
  const d1 = local.bindings.DB!
  for (const c of CASES) {
    await d1.prepare(`CREATE TABLE ${c.table} (id INTEGER PRIMARY KEY, v ${c.sqlType})`).run()
    await d1.batch(
      c.values.map((v, i) =>
        d1.prepare(`INSERT INTO ${c.table} (id, v) VALUES (?, ?)`).bind(i, typeof v === 'boolean' ? Number(v) : v),
      ),
    )
  }
})
afterAll(() => local?.dispose())

const keptBySql = async (c: Case, condition: Condition): Promise<number[]> => {
  const qc = queryContext('d1')
  const q = qc.db
    .selectFrom(c.table as never)
    .select(sql<number>`id`.as('id'))
    .where(compileCondition(qc, sql.ref(`${c.table}.v`), c.kind, condition))
    .orderBy('id' as never)
    .compile()
  const res = await local.bindings
    .DB!.prepare(q.sql)
    .bind(...q.parameters)
    .all()
  return ((res.results ?? []) as Array<{ id: number }>).map((r) => r.id)
}
const keptByMatch = (c: Case, condition: Condition): number[] =>
  c.values.flatMap((v, i) => (matchCondition(c.spec, condition, v) ? [i] : []))

describe('matchCondition keeps exactly the rows the D1 list query returns (D6)', () => {
  for (const c of CASES) {
    describe(`${c.table}`, () => {
      for (const raw of c.conditions)
        for (const negate of [false, true]) {
          const text = negate ? `not.${raw}` : raw
          it(JSON.stringify(text), async () => {
            const condition = parseCondition('v', c.spec, text)
            expect(keptByMatch(c, condition)).toEqual(await keptBySql(c, condition))
          })
        }
    })
  }

  it('is not vacuous: the cases keep some rows and drop some, a NOCASE column differs from a binary one, and null never survives a comparison or not.', async () => {
    const text = CASES.find((c) => c.table === 't_text')!
    const nocase = CASES.find((c) => c.table === 't_nocase')!
    const eq = (c: Case) => keptByMatch(c, parseCondition('v', c.spec, 'eq.alpha'))
    expect(eq(text)).toEqual([0])
    expect(eq(nocase)).toEqual([0, 1, 2])
    const nullIndex = TEXTS.indexOf(null)
    for (const raw of ['eq.alpha', 'not.eq.alpha', 'neq.alpha', 'not.in.(alpha)', 'not.like.a*', 'gt.a', 'not.gt.a'])
      expect(keptByMatch(text, parseCondition('v', text.spec, raw)), raw).not.toContain(nullIndex)
    expect(keptByMatch(text, parseCondition('v', text.spec, 'is.null'))).toEqual([nullIndex])
    expect(keptByMatch(text, parseCondition('v', text.spec, 'not.is.null'))).toHaveLength(TEXTS.length - 1)
    // code point order, as D1 compares UTF-8 bytes: an astral character sorts after a high BMP one
    expect(keptByMatch(text, parseCondition('v', text.spec, 'gt.～'))).toEqual([TEXTS.indexOf('😀')])
  })

  it('an absent field (a value the agent cannot read) matches nothing, under any operator, bare or negated', () => {
    const text = CASES.find((c) => c.table === 't_text')!
    for (const raw of ['eq.alpha', 'not.eq.alpha', 'is.null', 'not.is.null', 'neq.x', 'not.in.(x)'])
      expect(matchCondition(text.spec, parseCondition('v', text.spec, raw), undefined), raw).toBe(false)
  })
})
