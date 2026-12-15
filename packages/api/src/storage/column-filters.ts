import { sql, type Expression, type SqlBool } from 'kysely'
import { z } from 'zod'
import { bind, codecs, jsonRows, type ColumnKind, type QueryContext } from '@vibase/storage'
import { ApiError } from '../errors.js'
import { columnKindsOf, type PreparedResource } from './definition.js'

// [[CORE199]] D2-D6, built by [[CORE200]]: the column filter grammar (`[not.]<operator>.<operand>`, or a bare value = eq), the operators of each
// column kind, the operand parsers, the pattern translators and the SQL, and `withColumnFilters`, the explicit opt-in that makes every filterable
// column of a list a filter. Parsing is pure and synchronous (no query, no clock), like every definition extension.
//
// A parsed filter is one `Condition`. A list holds one condition per field today (`Record<field, Condition>`); a later `or=(...)`/`and=(...)`
// group is a list of Conditions joined by an operator, which `compileCondition` already composes as an expression, so grouping adds a layer above
// the parser and changes neither the grammar of a single condition nor its compiled form.

export const OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'like', 'ilike'] as const
export type Operator = (typeof OPERATORS)[number]
/** The column kinds a filter can take ([[CORE199]] D3): json and string_array columns are not filterable. */
export type FilterKind = 'uuid' | 'text' | 'integer' | 'timestamp' | 'boolean'
export type Operand = string | number | boolean | null
/** One parsed condition: `value` is the list for `in`, `null`/`true`/`false` for `is`, the pattern text for `like`/`ilike`, else one operand. */
export type Condition = { readonly not: boolean; readonly op: Operator; readonly value: Operand | readonly Operand[] }
/** [[CORE602]] D1: what one field's filter parses to: one `Condition` (a single condition, as before) or the list of them (2 to `MAX_CONDITIONS`), ANDed. */
export type FieldConditions = Condition | readonly Condition[]
/** [[CORE602]] D2: the most conditions one column filter carries; the one number behind the parser, the OpenAPI `maxItems` and the MCP schema. */
export const MAX_CONDITIONS = 4

export type ColumnFilterSpec = {
  readonly kind: FilterKind
  readonly nullable: boolean
  /** [[CORE201]] D18: `nocase` when the D1 column folds ASCII case in a plain comparison (`tags.name`); absent for byte order. Only text columns carry it. */
  readonly collation?: 'nocase'
  /** Validates each scalar operand (not patterns), after it parsed as its kind. */
  readonly schema?: { safeParse(v: unknown): { success: boolean; error?: { issues: readonly { message: string }[] } } }
  /** Applied to each scalar operand (`eq`, `neq`, comparisons, `in` items), never to a pattern. */
  readonly normalize?: (value: unknown, siblings: Readonly<Record<string, string | undefined>>) => unknown
  /** A sentence appended to the generated description. */
  readonly note?: string
}

/**
 * [[CORE201]] D18: the text columns of the D1 schema declared `COLLATE NOCASE`, as `table.column`: `eq`, `neq`, the comparisons and `in` fold ASCII case on them,
 * and the generated description says so. Checked in against `sqlite_master` by `filter-contract.integration.d1.test.ts` (exact, both ways).
 */
export const NOCASE_COLUMNS: ReadonlySet<string> = new Set(['tags.name', 'pipelines.name', 'pipeline_stages.name'])

const FILTERABLE: ReadonlySet<string> = new Set<FilterKind>(['uuid', 'text', 'integer', 'timestamp', 'boolean'])
const COMPARISONS: readonly Operator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in']
const BY_KIND: Record<FilterKind, readonly Operator[]> = {
  uuid: ['eq', 'neq', 'in'],
  text: [...COMPARISONS, 'like', 'ilike'],
  integer: COMPARISONS,
  timestamp: COMPARISONS,
  boolean: ['eq', 'neq'],
}
const MAX_TEXT = 1000
const MAX_PATTERN = 200
const MAX_IN = 100
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE = /^\d{4}-\d{2}-\d{2}$/
const OP_PREFIX = new RegExp(`^(${OPERATORS.join('|')})\\.(.*)$`, 's')
const NOT = 'not.'

/** The operators a kind offers, in the table's order; `is` is added for a nullable field ([[CORE199]] D3). */
export function operatorsFor(kind: FilterKind, nullable: boolean): readonly Operator[] {
  return OPERATORS.filter((op) => (op === 'is' ? nullable : BY_KIND[kind].includes(op)))
}

const refusal = (name: string, message: string) => new ApiError(400, 'validation_error', `filter ${name}: ${message}`)
const shown = (operand: string): string => JSON.stringify(operand.length > 40 ? `${operand.slice(0, 40)}...` : operand)

/** An operand as its kind: the stored form (lower-case UUID, safe integer, UTC ISO text). */
function scalar(name: string, kind: FilterKind, operand: string): Operand {
  switch (kind) {
    case 'uuid':
      if (!UUID.test(operand)) throw refusal(name, `${shown(operand)} is not a UUID`)
      return operand.toLowerCase()
    case 'integer': {
      const n = /^-?\d+$/.test(operand) ? Number(operand) : Number.NaN
      if (!Number.isSafeInteger(n)) throw refusal(name, `${shown(operand)} is not a safe integer`)
      return n
    }
    case 'boolean':
      if (operand !== 'true' && operand !== 'false') throw refusal(name, `${shown(operand)} is not true or false`)
      return operand === 'true'
    case 'timestamp':
      try {
        return codecs.timestamp.write(DATE.test(operand) ? `${operand}T00:00:00Z` : operand)
      } catch {
        throw refusal(name, `${shown(operand)} is not an ISO 8601 date or date-time with an offset`)
      }
    case 'text':
      if (operand.length > MAX_TEXT) throw refusal(name, `a text operand is at most ${MAX_TEXT} characters`)
      return operand
  }
}

const BAD_QUOTING = 'in has bad quoting: an item containing , ( ) or " must be double-quoted, with \\" for a quote'

/** `(a,"b,c",d)`: PostgREST's list. Items containing `,` `(` `)` or `"` are double-quoted, `\"` and `\\` escape inside quotes; unquoted items are trimmed. */
function parseList(name: string, text: string): string[] {
  if (!text.startsWith('(') || !text.endsWith(')') || text.length < 2)
    throw refusal(name, 'in needs a parenthesised list, as in in.(a,b)')
  const body = text.slice(1, -1)
  if (body.trim() === '') throw refusal(name, 'in needs at least 1 item')
  const items: string[] = []
  let i = 0
  for (;;) {
    while (body[i] === ' ') i++
    let item = ''
    if (body[i] === '"') {
      i++
      for (;;) {
        const ch = body[i]
        if (ch === undefined) throw refusal(name, BAD_QUOTING)
        if (ch === '\\' && (body[i + 1] === '"' || body[i + 1] === '\\')) {
          item += body[i + 1]
          i += 2
        } else if (ch === '"') {
          i++
          break
        } else {
          item += ch
          i++
        }
      }
      while (body[i] === ' ') i++
      if (i < body.length && body[i] !== ',') throw refusal(name, BAD_QUOTING)
    } else {
      const start = i
      while (i < body.length && body[i] !== ',') {
        if (body[i] === '"' || body[i] === '(' || body[i] === ')') throw refusal(name, BAD_QUOTING)
        i++
      }
      item = body.slice(start, i).trim()
      if (item === '') throw refusal(name, 'in has an empty item')
    }
    items.push(item)
    if (items.length > MAX_IN) throw refusal(name, `in takes at most ${MAX_IN} items (got ${countItems(body)})`)
    if (i >= body.length) return items
    i++ // the comma
    if (i >= body.length) throw refusal(name, 'in has an empty item')
  }
}

/** The item count of an over-long list, for the message only (quote-aware, so it agrees with the parser). */
function countItems(body: string): number {
  let n = 1
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && quoted) i++
    else if (body[i] === '"') quoted = !quoted
    else if (body[i] === ',' && !quoted) n++
  }
  return n
}

/**
 * Parses one filter value against the field's kind: the grammar, the operator's availability, each operand, then the field's options. `siblings` are
 * the other filters of the same call that are plain equalities (`kind=email` or `kind=eq.email`, as text), for an option that needs one of them
 * (identities `value` needs `kind`); a sibling with any other operator is absent.
 */
export function parseCondition(
  name: string,
  spec: ColumnFilterSpec,
  raw: string,
  siblings: Readonly<Record<string, string | undefined>> = {},
): Condition {
  let rest = raw
  let not = false
  if (raw.startsWith(NOT)) {
    not = true
    rest = raw.slice(NOT.length)
    if (!OP_PREFIX.test(rest)) throw refusal(name, 'not. needs an operator after it, as in not.eq.x')
  }
  const m = OP_PREFIX.exec(rest)
  const op: Operator = m ? (m[1] as Operator) : 'eq'
  const operand = m ? m[2]! : raw
  const available = operatorsFor(spec.kind, spec.nullable)
  if (!available.includes(op))
    throw refusal(name, `${op} is not available for ${spec.kind} (available: ${available.join(', ')})`)
  const each = (text: string): Operand => {
    let v = scalar(name, spec.kind, text)
    if (spec.schema) {
      const r = spec.schema.safeParse(v)
      if (!r.success) throw refusal(name, (r.error?.issues ?? []).map((i) => i.message).join('; ') || 'invalid')
    }
    if (spec.normalize) {
      try {
        v = spec.normalize(v, siblings) as Operand
      } catch (err) {
        if (err instanceof ApiError) throw err
        throw refusal(name, err instanceof Error ? err.message : 'invalid')
      }
    }
    return v
  }
  switch (op) {
    case 'in':
      return { not, op, value: parseList(name, operand).map(each) }
    case 'is':
      if (operand === 'null') return { not, op, value: null }
      if (operand === 'true' || operand === 'false') {
        if (spec.kind !== 'boolean') throw refusal(name, 'is.true and is.false are only for boolean fields')
        return { not, op, value: operand === 'true' }
      }
      throw refusal(name, 'is takes null, true or false')
    case 'like':
    case 'ilike':
      if (operand.length > MAX_PATTERN) throw refusal(name, `a pattern is at most ${MAX_PATTERN} characters`)
      return { not, op, value: operand }
    default:
      return { not, op, value: each(operand) }
  }
}

/**
 * [[CORE602]] D1, D2, D7: one field's filter value: a string (one condition) or a list of 1 to `MAX_CONDITIONS` of them, each parsed by `parseCondition`. One bad condition
 * refuses the call; with several, the message names which (`filter amount_minor: condition 2: ...`). A single condition parses and answers exactly as before.
 */
export function parseConditions(
  name: string,
  spec: ColumnFilterSpec,
  raw: unknown,
  siblings: Readonly<Record<string, string | undefined>> = {},
): FieldConditions {
  if (!Array.isArray(raw)) return parseCondition(name, spec, String(raw), siblings)
  if (raw.length === 0) throw refusal(name, 'needs at least 1 condition')
  if (raw.length > MAX_CONDITIONS) throw refusal(name, `at most ${MAX_CONDITIONS} conditions (got ${raw.length})`)
  const out = raw.map((item, i) => {
    try {
      return parseCondition(name, spec, String(item), siblings)
    } catch (err) {
      if (raw.length === 1 || !(err instanceof ApiError)) throw err
      throw new ApiError(
        400,
        'validation_error',
        err.message.replace(`filter ${name}: `, `filter ${name}: condition ${i + 1}: `),
      )
    }
  })
  return out.length === 1 ? out[0]! : out
}

/** [[CORE602]] D3: does this declared query parameter accept a list (a column filter)? Read from the schema, never from a list of names. */
export function acceptsList(schema: unknown): boolean {
  let def = (schema as { _zod?: { def?: any } } | undefined)?._zod?.def
  while (def && (def.type === 'optional' || def.type === 'nullable')) def = def.innerType?._zod?.def
  return (
    def?.type === 'union' &&
    (def.options as Array<{ _zod: { def: { type: string } } }>).some((o) => o._zod.def.type === 'array')
  )
}

/** [[CORE199]] D4: the operand's `*` is the wildcard of `ilike`; `%`, `_` and the escape character are literal (LIKE ... ESCAPE '\'). */
export const likePattern = (p: string): string => p.replace(/[\\%_*]/g, (c) => (c === '*' ? '%' : `\\${c}`))
/** [[CORE199]] D4: the operand's `*` is the wildcard of `like` (GLOB); `?`, `[` and `]` are bracketed to match themselves. */
export const globPattern = (p: string): string => p.replace(/[?[\]]/g, (c) => `[${c}]`)

const ESCAPE = sql.raw("escape '\\'")
const COMPARATORS = {
  eq: sql.raw('='),
  neq: sql.raw('<>'),
  gt: sql.raw('>'),
  gte: sql.raw('>='),
  lt: sql.raw('<'),
  lte: sql.raw('<='),
} as const

/**
 * The predicate for one condition on `column`. SQL null semantics ([[CORE199]] D3): a comparison, `in` and `not.` never match a null; only `is.null`
 * does (and `not.is.null` is its complement). `ilike` is `LIKE` on D1 (ASCII case folding only) and `ILIKE` on Postgres, `like` is `GLOB` on D1 (case
 * sensitive) and `LIKE` on Postgres, each with the same literal treatment of every character but `*`.
 */
export function compileCondition(
  qc: QueryContext,
  column: Expression<unknown>,
  kind: FilterKind,
  c: Condition,
): Expression<SqlBool> {
  const bound = (v: unknown) => bind(qc, kind as ColumnKind, v as string | number | boolean | null)
  const d1 = qc.dialect === 'd1'
  let e: Expression<SqlBool>
  switch (c.op) {
    case 'eq':
    case 'neq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      e = sql<SqlBool>`${column} ${COMPARATORS[c.op]} ${bound(c.value)}`
      break
    case 'in': {
      const rows = (c.value as readonly Operand[]).map((value) => ({ value }))
      e = sql<SqlBool>`${column} in (select ${sql.ref('s.value')} from ${jsonRows(qc, 's', { value: kind as ColumnKind }, rows)})`
      break
    }
    case 'is':
      if (c.value === null) return c.not ? sql<SqlBool>`${column} is not null` : sql<SqlBool>`${column} is null`
      e = sql<SqlBool>`${column} = ${bound(c.value)}`
      break
    case 'like':
      e = d1
        ? sql<SqlBool>`${column} glob ${globPattern(c.value as string)}`
        : sql<SqlBool>`${column} like ${bind(qc, 'text', likePattern(c.value as string))} ${ESCAPE}`
      break
    case 'ilike':
      e = sql<SqlBool>`${column} ${sql.raw(d1 ? 'like' : 'ilike')} ${bind(qc, 'text', likePattern(c.value as string))} ${ESCAPE}`
      break
  }
  return c.not ? sql<SqlBool>`not (${e})` : e
}

/** SQLite's NOCASE and LIKE fold ASCII letters only: `É` and `é` stay different. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))
/** D1 compares text by UTF-8 bytes, which is code point order (a UTF-16 compare puts an astral character before a high BMP one). */
function compareText(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0)!)
  const y = Array.from(b, (c) => c.codePointAt(0)!)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1
}
/** The operand's pieces between its `*` wildcards as a regular expression over the text: `*` is the only wildcard, every other character literal (what `globPattern` and `likePattern` make of it). */
const patternRegExp = (parts: string[]): RegExp =>
  new RegExp(`^${parts.map((p) => p.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('.*')}$`, 's')

/**
 * [[API1032]] D6: does `value`, as an event image carries it (a JSON string, number or boolean, `null`), satisfy `c`? The in-memory twin of `compileCondition`, with D1 as the oracle
 * (the contract suite runs both over the same rows): a comparison, `in`, `like`, `ilike` and `not.` never match a null (SQL null is neither true nor false); only `is.null` does and
 * `not.is.null` is its complement. NOCASE folds ASCII in `eq`/`neq`/comparisons/`in` only; `like` (GLOB) is case-sensitive and `ilike` (LIKE) folds ASCII whatever the column's collation.
 * An absent value (`undefined`: the field is not in the image the agent may read) matches nothing, under `not.` and `is.null` too: it fails closed.
 */
export function matchCondition(spec: ColumnFilterSpec, c: Condition, value: unknown): boolean {
  if (value === undefined) return false
  if (c.op === 'is' && c.value === null) return c.not ? value !== null : value === null
  if (value === null) return false
  const text = spec.kind === 'text' || spec.kind === 'uuid'
  const fold = spec.collation === 'nocase' ? asciiLower : (s: string) => s
  const same = (a: unknown, b: unknown) =>
    typeof a === 'string' && typeof b === 'string' ? fold(a) === fold(b) : a === b
  const order = (a: unknown, b: unknown): number =>
    typeof a === 'string' && typeof b === 'string'
      ? compareText(fold(a), fold(b))
      : (a as number) < (b as number)
        ? -1
        : (a as number) > (b as number)
          ? 1
          : 0
  let hit: boolean
  switch (c.op) {
    case 'eq':
    case 'is':
      hit = same(value, c.value)
      break
    case 'neq':
      hit = !same(value, c.value)
      break
    case 'gt':
      hit = order(value, c.value) > 0
      break
    case 'gte':
      hit = order(value, c.value) >= 0
      break
    case 'lt':
      hit = order(value, c.value) < 0
      break
    case 'lte':
      hit = order(value, c.value) <= 0
      break
    case 'in':
      hit = (c.value as readonly Operand[]).some((item) => same(value, item))
      break
    case 'like':
      hit = text && patternRegExp((c.value as string).split('*')).test(String(value))
      break
    case 'ilike':
      hit = text && patternRegExp(asciiLower(c.value as string).split('*')).test(asciiLower(String(value)))
      break
  }
  return c.not ? !hit : hit
}

const EXAMPLES: Record<FilterKind, (name: string) => string> = {
  uuid: (n) => `${n}=in.(<uuid>,<uuid>)`,
  text: (n) => `${n}=ilike.*acme*`,
  integer: (n) => `${n}=gt.500000`,
  timestamp: (n) => `${n}=gte.2026-11-01`,
  boolean: (n) => `${n}=eq.true`,
}
const KIND_LABEL: Record<FilterKind, string> = {
  uuid: 'uuid',
  text: 'text',
  integer: 'integer',
  timestamp: 'timestamp',
  boolean: 'boolean',
}

const RANGE_BOUNDS: Partial<Record<FilterKind, [string, string]>> = {
  text: ['a', 'n'],
  integer: ['100', '500'],
  timestamp: ['2026-11-01', '2026-12-01'],
}
/** [[CORE605]] D9: a range example for the kinds whose operator table has both a lower and an upper bound ([[CORE602]]); none for the others. */
function rangeExample(name: string, spec: ColumnFilterSpec): string {
  const ops = operatorsFor(spec.kind, spec.nullable)
  const bounds = RANGE_BOUNDS[spec.kind]
  if (!bounds || !ops.includes('gte') || !ops.includes('lt')) return ''
  return ` A range is two conditions: ${name}=gte.${bounds[0]}&${name}=lt.${bounds[1]}.`
}

/** The parameter description, from the same table that validates the operator ([[CORE199]] D9), so the text cannot drift from the parser. */
export function describeColumnFilter(name: string, spec: ColumnFilterSpec): string {
  const parts = [
    `Filter by ${name} (${KIND_LABEL[spec.kind]}${spec.nullable ? ', can be null' : ''}). A bare value means equals; otherwise [not.]<operator>.<value>. Repeat the parameter up to ${MAX_CONDITIONS} times to combine conditions on the field; they AND together and with the other filters.`,
    `Operators: ${operatorsFor(spec.kind, spec.nullable).join(', ')}.`,
    `Example: ${EXAMPLES[spec.kind](name)}.${rangeExample(name, spec)}`,
    'Comparisons, neq and not. never match a null value; is.null does.',
    'neq, not., like and ilike read every live row of the organisation, whatever the index.',
  ]
  if (spec.kind === 'text') {
    parts.push('Patterns: * is the wildcard; like is case-sensitive, ilike folds ASCII case only.')
    parts.push(
      spec.collation === 'nocase'
        ? 'Comparison folds ASCII case (the column is case-insensitive, as its uniqueness is), so eq.CONSULTANCY matches consultancy.'
        : 'Comparison is by byte order.',
    )
  }
  if (spec.kind === 'timestamp') parts.push('A value is a date (midnight UTC) or an ISO 8601 date-time with an offset.')
  if (spec.note) parts.push(spec.note)
  parts.push(
    `A value that starts with not. or an operator name and a dot is read as an operator: send ${name}=eq.<value> for a literal.`,
  )
  return parts.join(' ')
}

const LIST_PARAMETERS: readonly string[] = ['after', 'limit', 'sort', 'order']

type Metadata = {
  readonly name: string
  readonly table?: string
  readonly columns: Readonly<Record<string, ColumnKind>>
  readonly record: { readonly shape: Readonly<Record<string, unknown>> }
  readonly filters?: Readonly<Record<string, unknown>>
  readonly customFilters?: Readonly<Record<string, unknown>>
}

/**
 * [[CORE199]] D6: every record field that is a column of a filterable kind, in record field order.
 * `filters` supplies per-column options (`schema`, `normalize`); a key there that is not such a column, a column named like a list parameter, and a
 * column named like a custom filter are load errors. Nullability is read from the record schema (a field that accepts null).
 */
export function resolveColumnFilters(
  meta: Metadata,
  notes: Readonly<Record<string, string>> = {},
): Readonly<Record<string, ColumnFilterSpec>> {
  const out: Record<string, ColumnFilterSpec> = {}
  for (const [field, schema] of Object.entries(meta.record.shape)) {
    const kind = Object.hasOwn(meta.columns, field) ? meta.columns[field] : undefined
    if (!kind || !FILTERABLE.has(kind)) continue
    if (LIST_PARAMETERS.includes(field))
      throw new Error(`column filter "${field}" is a list parameter and cannot also be a filter (${meta.name})`)
    if (Object.hasOwn(meta.customFilters ?? {}, field))
      throw new Error(`column filter "${field}" is also a custom filter (${meta.name})`)
    const option = (meta.filters?.[field] ?? {}) as {
      schema?: ColumnFilterSpec['schema']
      normalize?: ColumnFilterSpec['normalize']
    }
    out[field] = {
      kind: kind as FilterKind,
      nullable: (schema as z.ZodType).safeParse(null).success,
      ...(kind === 'text' && NOCASE_COLUMNS.has(`${meta.table}.${field}`) ? { collation: 'nocase' as const } : {}),
      ...(option.schema ? { schema: option.schema } : {}),
      ...(option.normalize ? { normalize: option.normalize } : {}),
      ...(notes[field] ? { note: notes[field] } : {}),
    }
  }
  for (const key of Object.keys(meta.filters ?? {})) {
    if (!Object.hasOwn(out, key)) throw new Error(`filters key "${key}" is not a filterable column of ${meta.name}`)
  }
  for (const key of Object.keys(notes)) {
    if (!Object.hasOwn(out, key)) throw new Error(`filter note "${key}" is not a filterable column of ${meta.name}`)
  }
  return Object.freeze(out)
}

/**
 * Explicit opt-in to the column filter grammar for a list (the counterpart of `withColumnSorts`). `notes` adds a sentence to a column's generated
 * description (deals: the money recipe on `amount_minor`).
 */
export function withColumnFilters<T extends PreparedResource>(
  def: T,
  notes: Readonly<Record<string, string>> = {},
): T & { readonly columnFilters: Readonly<Record<string, ColumnFilterSpec>> } {
  const columnFilters = resolveColumnFilters(
    {
      name: def.name,
      table: def.table,
      columns: columnKindsOf(def),
      record: def.record,
      filters: def.filters,
      customFilters: def.customFilters,
    },
    notes,
  )
  return { ...def, columnFilters }
}

/** The query parameters of a list's column filters (a string, or a list of strings), each described from the operator table ([[CORE200]] D9); shared by the generated list and the hand-written action_executions one. */
export function columnFilterParams(def: {
  readonly columnFilters?: Readonly<Record<string, ColumnFilterSpec>>
}): Record<string, z.ZodType> {
  return Object.fromEntries(
    Object.entries(def.columnFilters ?? {}).map(([key, spec]) => [
      key,
      // [[CORE602]] D4: a string (one condition) or 1 to MAX_CONDITIONS strings (the repeated parameter); `x-vibase-filter` lands on the OpenAPI parameter, never on the schema.
      z
        .union([z.string(), z.array(z.string()).min(1).max(MAX_CONDITIONS)])
        .describe(describeColumnFilter(key, spec))
        .meta({
          param: { 'x-vibase-filter': { kind: spec.kind, operators: [...operatorsFor(spec.kind, spec.nullable)] } },
        })
        .optional(),
    ]),
  )
}
