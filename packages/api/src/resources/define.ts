import { z } from 'zod'
import { ApiError } from '../errors.js'
import { OPERATORS, parseConditions, type ColumnFilterSpec } from '../storage/column-filters.js'
import { SORT_ORDERS, decodeCursor, type SortKind, type SortOrder, type SortRequest } from './sort-cursor.js'

const OPERATOR_NAMES: readonly string[] = OPERATORS

export type Filter = {
  schema: z.ZodType
  normalize?: (value: unknown, filters: Record<string, unknown>) => unknown
}
export type CrudAction = 'list' | 'get' | 'create' | 'update' | 'delete'
export const CRUD_ACTIONS: readonly CrudAction[] = ['list', 'get', 'create', 'update', 'delete']
type Named = {
  name: string
  operations?: readonly CrudAction[]
  scopeResource?: string
  readAction?: 'read' | 'read_metadata'
}
export const crudActions = (def: Named): readonly CrudAction[] => def.operations ?? CRUD_ACTIONS
export const scopeResourceOf = (def: Named): string => def.scopeResource ?? def.name
/** [[API516]] D7: the action that reads the definition's records (default `read`). */
export const readActionOf = (def: Named): 'read' | 'read_metadata' => def.readAction ?? 'read'
/** The REST path of a resource: `_` becomes `-`; a custom object's `__c` suffix is kept verbatim and only its stem is translated (`/session-recordings__c`, [[CORE692]] D1). */
export const resourcePath = (def: Named): string => {
  const suffix = def.name.endsWith('__c') ? '__c' : ''
  return '/' + def.name.slice(0, def.name.length - suffix.length).replaceAll('_', '-') + suffix
}
/**
 * A validation failure as one sentence. An issue on an extension field ([[CORE559]] P3: a `<name>__c` key of a built-in) names it, so a caller learns which field was missing or null; every other issue is its message alone, as it
 * always was (the core fields' error bodies are pinned by `fixtures/wire-core554`).
 */
const issues = (e: z.ZodError) =>
  e.issues
    .map((i) => (String(i.path[0] ?? '').endsWith('__c') ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ')

/** Parses `input` with a schema, turning a zod failure into `validation_error`. */
export function parseInput(schema: z.ZodType, input: unknown): Record<string, unknown> {
  const r = schema.safeParse(input)
  if (!r.success) throw new ApiError(400, 'validation_error', issues(r.error))
  return r.data as Record<string, unknown>
}

const LIMIT = z.coerce.number().int().min(1).max(200)

/**
 * What parseListQuery needs of a definition. `sorts` names derived fields ([[CORE133]] D8): only a list that declares them takes `sort` and
 * `order`; on any other list those are not parameters, so `sort` is an unknown filter as it always was.
 */
type ListDef = {
  columnFilters?: Readonly<Record<string, ColumnFilterSpec>>
  filters?: Record<string, Filter>
  customFilters?: Record<string, Filter>
  sorts?: readonly string[]
  sortKinds?: Readonly<Record<string, SortKind>>
  derived?: Record<string, { kind: string }>
  deletedState?: { description: string }
}

/** [[CHN857]] D4: the values of `state` on a list that declares `deletedState`; the first is the default. */
export const LIST_STATES = ['connected', 'disconnected'] as const
/** [[CHN857]] P2: marks the cursor of the disconnected list. `.` is in neither a UUID nor base64url, so no connected cursor starts with it. */
export const DISCONNECTED_CURSOR = 'disconnected.'

/** The operand of a filter value that is a plain equality (bare, or `eq.<operand>`), else undefined. A bare value that starts like an operator is an operator expression, as the parser reads it. */
function equalityOf(raw: string): string | undefined {
  const m = /^([a-z]+)\.(.*)$/s.exec(raw)
  if (!m || !OPERATOR_NAMES.includes(m[1]!)) return raw.startsWith('not.') ? undefined : raw
  return m[1] === 'eq' ? m[2] : undefined
}

/**
 * [[CORE201]] D10, [[CORE602]] D8: the plain equalities among a call's filters, by field, as text: an option that reads another filter sees only these. A field with two or more conditions is
 * not a plain equality, even when one of them is `eq`. Shared with a webhook subscription's conditions ([[API1032]] D4), which are the same grammar.
 */
export function plainEqualities(filters: Readonly<Record<string, unknown>>): Record<string, string | undefined> {
  const siblings: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(filters))
    siblings[key] = Array.isArray(value)
      ? value.length === 1
        ? equalityOf(String(value[0]))
        : undefined
      : equalityOf(String(value))
  return siblings
}

export function parseListQuery(
  def: ListDef,
  raw: {
    after?: unknown
    limit?: unknown
    sort?: unknown
    order?: unknown
    state?: unknown
    filters?: Record<string, string | readonly string[]>
  },
): {
  after: string | null
  limit: number
  filters: Record<string, unknown>
  sort: SortRequest | null
  /** Set when the soft-deleted rows are listed instead of the live ones ([[CHN857]] D4). */
  deleted?: true
} {
  let limit = 50
  if (raw.limit !== undefined) {
    const l = LIMIT.safeParse(raw.limit)
    if (!l.success) throw new ApiError(400, 'validation_error', `limit: ${issues(l.error)}`)
    limit = l.data
  }
  let deleted: boolean = false
  let rawAfter = raw.after
  if (raw.state !== undefined) {
    if (!def.deletedState) throw new ApiError(400, 'validation_error', 'unknown filter: state')
    if (typeof raw.state !== 'string' || !(LIST_STATES as readonly string[]).includes(raw.state))
      throw new ApiError(400, 'validation_error', `state must be one of: ${LIST_STATES.join(', ')}`)
    deleted = raw.state === 'disconnected'
  }
  if (def.deletedState && rawAfter !== undefined && rawAfter !== null) {
    const marked = typeof rawAfter === 'string' && rawAfter.startsWith(DISCONNECTED_CURSOR)
    if (marked !== deleted)
      throw new ApiError(
        400,
        'invalid_cursor',
        `after is not a cursor of state=${deleted ? 'disconnected' : 'connected'}`,
      )
    if (marked) rawAfter = (rawAfter as string).slice(DISCONNECTED_CURSOR.length)
  }
  const sorts = def.sorts ?? []
  for (const key of ['sort', 'order'] as const)
    if (sorts.length === 0 && raw[key] !== undefined)
      throw new ApiError(400, 'validation_error', `unknown filter: ${key}`)
  let sort: SortRequest | null = null
  if (raw.sort !== undefined) {
    if (typeof raw.sort !== 'string' || !sorts.includes(raw.sort))
      throw new ApiError(400, 'validation_error', `sort must be one of: ${sorts.join(', ')}`)
    let order: SortOrder = 'asc'
    if (raw.order !== undefined) {
      if (typeof raw.order !== 'string' || !(SORT_ORDERS as readonly string[]).includes(raw.order))
        throw new ApiError(400, 'validation_error', `order must be one of: ${SORT_ORDERS.join(', ')}`)
      order = raw.order as SortOrder
    }
    const kind = (def.sortKinds?.[raw.sort] ?? def.derived?.[raw.sort]?.kind) as SortKind
    sort = {
      field: raw.sort,
      order,
      kind,
      position: rawAfter === undefined || rawAfter === null ? null : decodeCursor(rawAfter, raw.sort, order, kind),
    }
  } else if (raw.order !== undefined) throw new ApiError(400, 'validation_error', 'order needs sort')
  // [[CHN857]] P1: without `sort`, the disconnected list is the newest disconnect first: the sorted path over `deleted_at`.
  else if (deleted)
    sort = {
      field: 'deleted_at',
      order: 'desc',
      kind: 'timestamp',
      position:
        rawAfter === undefined || rawAfter === null ? null : decodeCursor(rawAfter, 'deleted_at', 'desc', 'timestamp'),
    }
  let after: string | null = null
  if (sort === null && rawAfter !== undefined && rawAfter !== null) {
    const a = z.uuid().safeParse(rawAfter)
    if (!a.success)
      throw new ApiError(
        400,
        'validation_error',
        sorts.length > 0
          ? 'after must be a UUID (a sorted cursor needs the sort and order it came from)'
          : 'after must be a UUID',
      )
    after = a.data
  }
  const declared = { ...(def.filters ?? {}), ...(def.customFilters ?? {}) }
  // [[CORE201]] D10: an option that reads another filter (identities `value` needs `kind`) sees only the plain equalities of the call.
  const siblings = plainEqualities(raw.filters ?? {})
  const parsed: Record<string, unknown> = {}
  const conditions: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw.filters ?? {})) {
    // [[CORE200]] D2-D6: a column filter of a list that adopted `withColumnFilters` is a condition in the grammar, parsed against its kind.
    const column = def.columnFilters && Object.hasOwn(def.columnFilters, key) ? def.columnFilters[key] : undefined
    if (column) {
      conditions[key] = parseConditions(key, column, value, siblings)
      continue
    }
    const filter = Object.hasOwn(declared, key) ? declared[key] : undefined
    if (!filter) throw new ApiError(400, 'validation_error', `unknown filter: ${key}`)
    // [[CORE602]] D3: only a column filter takes a list.
    if (Array.isArray(value)) throw new ApiError(400, 'validation_error', `filter ${key}: takes one value, not a list`)
    const r = filter.schema.safeParse(value)
    if (!r.success) throw new ApiError(400, 'validation_error', `filter ${key}: ${issues(r.error)}`)
    parsed[key] = r.data
  }
  const filters: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    const normalize = Object.hasOwn(declared, key) ? declared[key]!.normalize : undefined
    if (!normalize) {
      filters[key] = value
      continue
    }
    try {
      filters[key] = normalize(value, parsed)
    } catch (err) {
      if (err instanceof ApiError) throw err
      throw new ApiError(400, 'validation_error', `filter ${key}: ${err instanceof Error ? err.message : 'invalid'}`)
    }
  }
  return { after, limit, filters: { ...conditions, ...filters }, sort, ...(deleted ? { deleted } : {}) }
}
