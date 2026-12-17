import type { Role } from '../auth/roles.js'
import type { Expression, ExpressionBuilder, SelectType, SqlBool } from 'kysely'
import type { z } from 'zod'
import { COLUMN_KINDS, checkEmbed, type ColumnKind, type EmbedSpec } from '@vibase/storage'
import type {
  ColumnOf,
  PreparedOperation,
  PublicColumn,
  PhysicalTable,
  QueryContext,
  Read,
  RowOf,
  Step,
  StorageDatabase,
  SyncHook,
  Table,
  ValueOf,
  Row,
} from '@vibase/storage'
import type { Actor } from '../auth/types.js'
import type { Surface } from '../surfaces.js'
import type { CrudAction, Filter } from '../resources/define.js'
import type { ColumnFilterSpec } from './column-filters.js'
import type { AggregateSpec } from './aggregate.js'
import type { Scope, ScopeSet } from '../scopes.js'
import type { SortKind } from '../resources/sort-cursor.js'
import type { ObjectStore } from '../objects/store.js'
import type { FieldDeclaration, ObjectDeclaration } from '../custom/declaration.js'

/**
 * The tables a definition may name at the type level. A table without a physical D1/Postgres counterpart in
 * COLUMN_KINDS is rejected when the definition is created (`definePreparedResource`).
 */
export type CrudTable = Table

/** What a prepared operation is built with: the trusted identity and the unit's injected clock and id source. */
export interface PreparedEnv {
  /** Send-specific immutable authored bytes are stored before the authorisation unit (AGT166 D64). */
  readonly objects?: ObjectStore
  readonly actor: Actor
  readonly organizationId: string
  readonly scopes: ScopeSet
  /** The workspace role of a user, as read from the token on this request; absent for agents and where the composition reads none ([[CHN857]] D17). */
  readonly role?: Role
  /** [[CORE630]] D10: every scope the registry declares, set by the registry for the agent operations, whose grant check reads it instead of the caller's own scopes. Absent: nothing custom is declared. */
  readonly declaredScopes?: readonly string[]
  readonly now: Date
  newId(): string
  /** The injected random source (CORE40 P8), beside the clock and ids, so golden runs can record a key. */
  randomBytes(n: number): Uint8Array
}

export type WriteMeta = { readonly op: 'create' | 'update'; readonly now: Date }

/**
 * A reference column's target ([[CORE36]] D4): a portable table, and `live` to require `deleted_at IS NULL`. The plan
 * read (`400 invalid_reference`) and the commit-time guard use ONE predicate: `id = v`, plus
 * `deleted_at IS NULL` when `live`.
 */
export type ReferenceTarget =
  | {
      readonly table:
        | 'principals'
        | 'companies'
        | 'contacts'
        | 'files'
        | 'pipelines'
        | 'pipeline_stages'
        | 'deals'
        | 'tasks'
      readonly live?: boolean
      readonly custom?: never
    }
  | {
      /** [[CORE541]] D21: a custom object's table, which is not in `COLUMN_KINDS`, always has `deleted_at`, and is always live. */
      readonly table: `${string}__c`
      readonly live: true
      readonly custom: true
    }

/** A refusal decided from a plan read (a domain or an address already taken): the core runs `read`, then `refuse(row | null)`. */
export interface Conflict {
  readonly read: Read
  readonly refuse: (found: Row | null) => void
}
/**
 * [[CORE573]] D11: a hold on a generated update or delete, decided from one extra plan read and asserted again at commit. `refuse` sees the
 * read's row (`null` when absent) and throws the refusal; `guard` is ANDed into the write's WHERE, given the before record (null: the write
 * changes nothing the hold protects, e.g. a no-op patch), so a row that appears between plan and commit aborts the unit.
 */
export interface WriteHold {
  readonly read: Read
  readonly refuse: (found: Row | null) => void
  readonly guard: (before: Record<string, unknown>) => Expression<SqlBool> | null
}
export type Values = Record<string, unknown>

/** A computed column's value: a literal of the column's type or an expression producing it. */
type ComputedValue<T extends Table, C extends ColumnOf<T>> =
  | ValueOf<T, C>
  | Expression<ValueOf<T, C> | SelectType<StorageDatabase[T][C & keyof StorageDatabase[T]]>>
type Computed<T extends Table> = { [C in ColumnOf<T>]?: ComputedValue<T, C> }
type Stored<T extends Table> = { [C in ColumnOf<T>]?: ValueOf<T, C> }

/**
 * An embedded child set of a record ([[CORE25]] D50): the child table, the column pointing at the parent, the columns
 * rendered into each element and their order. All are checked against the child table at the call site.
 */
export type EmbedDecl<Child extends Table = Table> = {
  readonly table: Child
  readonly key: ColumnOf<Child>
  readonly columns: readonly ColumnOf<Child>[]
  readonly orderBy: readonly ColumnOf<Child>[]
  /** One column, rendered as the bare value (`string[]`) instead of an object ([[CHN406]] D3). */
  readonly scalar?: boolean
  /** The child table soft-deletes: lifted rows are left out of the embed ([[CORE817]] D22). */
  readonly live?: boolean
}
/** Embed field name -> child table, as inferred from the `embed` declaration. */
export type EmbedMap = Readonly<Record<string, Table>>
/** The embed fields, or none when E could not be inferred (a failed declaration falls back to the wide constraint, which must not read as "every key is an embed"). */
export type EmbedKeys<E> = string extends keyof E ? never : keyof E
export type EmbedInput<E extends EmbedMap> = { readonly [F in keyof E]: EmbedDecl<E[F]> }

/**
 * A derived field of a record ([[CORE131]] D1): read-only, computed from other tables when the record is read, never stored and
 * never in an event. `kind` is a column kind its value decodes as; `expression` returns a scalar fragment correlated on the parent row
 * (`parent('id')` is a reference to the parent table's column), already in the stored form of the kind (timestamps as ISO text).
 * Synchronous and DB-free like an embed. The field is rendered only for callers holding every scope in `requires`; `filters`
 * names the definition's custom filters that filter on it (schema discovery lists them).
 */
export type DerivedKind = 'timestamp' | 'text' | 'integer' | 'boolean' | 'json'
export type DerivedDecl<K extends DerivedKind = DerivedKind> = {
  readonly kind: K
  readonly expression: (qc: QueryContext, parent: (column: string) => Expression<unknown>) => Expression<unknown>
  readonly requires?: readonly Scope[]
  readonly filters?: readonly string[]
}
/** What a derived field of each kind decodes to. */
type DerivedValue = { timestamp: string; text: string; integer: number; boolean: boolean; json: unknown }
/** Derived field name -> kind, as inferred from the `derived` declaration. */
export type DerivedMap = Readonly<Record<string, DerivedKind>>
/** The derived fields, or none when D could not be inferred. */
export type DerivedKeys<D> = string extends keyof D ? never : keyof D
export type DerivedInput<D extends DerivedMap> = { readonly [F in keyof D]: DerivedDecl<D[F]> }

/**
 * A record shape is valid for table `T` when every key is a PUBLIC column of `T` (secret columns are excluded)
 * and each field's output type fits the stored column, or an embed field of the definition whose schema is an array.
 * Anything else maps to `never`, so the call site fails.
 */
export type RecordShape<
  T extends Table,
  S,
  E extends EmbedMap = {},
  D extends DerivedMap = {},
  F extends string = never,
> = {
  [K in keyof S]: K extends DerivedKeys<D>
    ? S[K] extends z.ZodType<infer O>
      ? [O] extends [DerivedValue[D[K & keyof D]] | null | undefined]
        ? S[K]
        : never
      : never
    : K extends EmbedKeys<E>
      ? S[K] extends z.ZodType<infer O>
        ? [K extends F ? Exclude<O, undefined> : O] extends [readonly unknown[]]
          ? S[K]
          : never
        : never
      : K extends PublicColumn<T>
        ? S[K] extends z.ZodType<infer O>
          ? [K extends F ? Exclude<O, undefined> : O] extends [RowOf<T>[K]]
            ? S[K]
            : never
          : never
        : never
}

/**
 * The content fields of a record ([[API514]] D5): present only for a caller holding `requires`. A caller below that level gets the record
 * without these keys (absent, not null) on every output path, through the one projection function (`storage/projection.ts`). The record
 * schema names each as an optional field.
 */
export type ContentDecl<F extends string = string> = {
  readonly fields: readonly F[]
  readonly requires: Scope
}

/**
 * A list filter that is not a column of the table ([[CORE25]] D51): an engine-neutral predicate, e.g. an `EXISTS` over a
 * child table. Synchronous and DB-free like every extension: it returns a Kysely fragment and never runs a query.
 */
export type CustomFilter = Filter & {
  readonly where: (qc: QueryContext, value: unknown) => Expression<SqlBool>
  /** Scopes the caller needs on top of the list's own to use this filter ([[CORE129]] D12): checked before the query, `403 insufficient_scope` naming the first missing one. */
  readonly requires?: readonly Scope[]
  /** [[CORE549]]: set when no index serves the filter: discovery reports it `indexed: false` with this reason. Absent: the filter is not measured (`indexed: null`). */
  readonly cost?: string
}

/**
 * A resource served by the generic prepared CRUD core ([[CORE35]] D3), generic over its concrete table.
 * Extension points are synchronous and DB-free: they return values or Kysely fragments and never run a query.
 */
export interface PreparedResource<T extends CrudTable = CrudTable, R extends { id: string } = { id: string }> {
  /** [[API32]] D1: which surface serves the definition's operations; required, no default. */
  readonly surface: Surface
  readonly name: string
  readonly eventName: string
  /**
   * [[DX990]] D2: the event actions a hand-written or system writer emits for this resource beyond the ones its generated writes give (`created`,
   * `updated`, `deleted` by `operations`): `merged`, `stage_changed`, or one of those three where no operation here writes it. The source-scan test
   * (`events/catalog-writers.test.ts`) fails on a writer whose action is missing.
   */
  readonly emits?: readonly string[]
  readonly table: T
  /**
   * The column kinds of a table that is NOT in `COLUMN_KINDS`. Absent on every built-in definition, whose kinds are `COLUMN_KINDS[table]`. Set by `defineGrammarResource` ([[CORE329]] P4: the control plane's `api_keys`; only the list
   * parameters, sorts, filters and shapes read it, and nothing generated for it may run against the CRM database) and by `defineCustomObject` ([[CORE315]] D23: a custom object's table, which the generic CRUD does run).
   */
  readonly columnKinds?: Readonly<Record<string, ColumnKind>>
  /** The public record. Its keys are the projection; none may be a secret column. */
  readonly record: z.ZodType<R> & { shape: Record<string, unknown> }
  /** [[CORE662]] D10: the answer schema of `update` when it carries more than the record (only `agents.update`'s `sign_in_notice`); the operation's override builds it. `get` and `list` keep the record. */
  readonly updateRecord?: z.ZodType
  readonly create?: z.ZodObject
  readonly update?: z.ZodObject
  readonly operations?: readonly CrudAction[]
  readonly scopeResource?: string
  /**
   * [[API516]] D7: the action of `scopeResource` that reads this definition's records: list, get, the association endpoint, feed visibility and schema `read_scope` all follow it.
   * Absent: `read`. `messages` and `threads` declare `read_metadata`, the subject level; their content still needs `messages:read` ([[API514]] D5, D8).
   */
  readonly readAction?: 'read' | 'read_metadata'
  /** [[CHN5]] D29: the table exists on D1 only, so every generated operation answers `501 not_implemented` on another engine (checked before any unit runs). */
  readonly d1Only?: boolean
  /**
   * [[AGT8]] D32: set (with the reason a client is told) when the definition's generated writes may not be the target of an action
   * request. Absent: its create, update and delete are proposable (the manifest test pins the resulting list).
   */
  readonly notProposable?: string
  /**
   * [[CHN410]] P1: set (with the sentence a client is told) when the definition's generated writes need a signed-in person: an agent actor is refused `403 user_required` even when it holds the write scope.
   * Checked in `prepare`, after the scope and before the body is read, so it comes before any `400`.
   */
  readonly humanOnly?: string
  /**
   * [[CORE817]] D22: the resource whose `write` scope also passes the gate of this definition's generated writes (create and delete here): the definition's `override` and `hold`
   * then decide the authority per row. The definition's own `write` stays the declared scope.
   */
  readonly alsoWrittenBy?: string
  /** [[CHN410]] D13: the long description of a generated operation, where the summary is not enough (a CLI-shaped example for a resource the CLI derives); absent: none, as before. */
  readonly descriptions?: Partial<Record<CrudAction, string>>
  /**
   * [[CORE62]] D9: the table may be an endpoint of an association. The associable set, and each type's read scope
   * (`scopeResource`), come from the registry's definitions; table names reach SQL from here, never from input.
   */
  readonly associable?: boolean
  /**
   * [[CORE129]] D8: the table types this one may be linked to. Absent: any associable type. `associations.create` refuses a pair when
   * either end declares a list that does not contain the other (`400 validation_error`); the names are checked against the associable set at registry load.
   */
  readonly neighbours?: readonly string[]
  /**
   * [[CORE915]] D2: records of the table can be put on a tag. The taggable set is derived from the definitions that say so (the five built-ins of [[CORE129]] D8 and every custom object declaring `taggable`);
   * the tag definition's `neighbours` are computed from it (`taggableNeighbours`), so there is no second copy of the set.
   */
  readonly taggable?: boolean
  /** [[CORE915]] D2: set on the tag definition only: its neighbours are the registry's taggable associable tables, derived where the endpoint types are (`endpointTypesOf`), whatever the registry holds. */
  readonly taggableNeighbours?: boolean
  readonly agentWritable?: readonly string[]
  readonly filters?: { readonly [K in ColumnOf<T>]?: Filter }
  /**
   * [[CORE199]] D6, set only by `withColumnFilters`: the columns of the list that take the filter grammar, with their kind and nullability. For those,
   * `filters` is the per-column options (`schema`, `normalize`); a list without it keeps equality filters on the columns `filters` names.
   */
  readonly columnFilters?: Readonly<Record<string, ColumnFilterSpec>>
  /** [[CORE202]] D13, D19, set only by `withAggregate`: the fields each function takes and the money declaration. A list without it has no aggregate operation. */
  readonly aggregate?: AggregateSpec
  /** List filters that are not columns (their keys never are, and never also in `filters`): `where` is ANDed into the list query. */
  readonly customFilters?: Readonly<Record<string, CustomFilter>>
  /** Embedded child rows rendered into the record and into an event's `after` (the record names the field as an array). */
  readonly embed?: Readonly<Record<string, EmbedSpec>>
  /**
   * [[CORE131]] D1: record fields computed from other tables (read-only, not columns, never in events). The record schema must name
   * each as an optional field: it is absent for a caller without the field's `requires` scopes.
   */
  readonly derived?: Readonly<Record<string, DerivedDecl>>
  /**
   * [[CHN1069]] D20: stored columns that a record READ takes through an expression instead of the stored value (a read that carries the derived fields; never an event's rendering,
   * which keeps the stored column): the expression sees the parent row as `parent(column)`. `connections.capabilities` is the one use: the stored array for a connector's
   * connection, derived from the grants for a built-in one.
   */
  readonly readAs?: Readonly<Record<string, DerivedDecl['expression']>>
  /** [[API514]] D5: the record's content fields and the scope that reveals them. Absent: the record has no content field (a thread). */
  readonly content?: ContentDecl
  /**
   * [[CORE133]] D8: the derived fields a list can be sorted by (names from `derived`; stored columns come later). A list that declares them takes
   * `sort` and `order`, pages sorted results with an opaque cursor bound to that sort, and types `after`/`next_cursor` as strings.
   * `null` sorts as the oldest value and ties break on `id` in the same direction.
   */
  readonly sorts?: readonly string[]
  /**
   * [[CORE188]] D2: text appended to the list's `sort` parameter description, for a list whose sorted fields need a meaning spelled out
   * (action_executions). Absent on every other list, so their text is unchanged.
   */
  readonly sortNote?: string
  /** CORE170: resolved column/derived kinds, supplied only by the explicit withColumnSorts capability. */
  readonly sortKinds?: Readonly<Record<string, SortKind>>
  /** Columns that must reference a visible row of a portable table (checked after existence, re-checked at commit). */
  readonly references?: { readonly [K in ColumnOf<T>]?: ReferenceTarget }
  /**
   * [[CORE541]] D33: set only by `defineCustomObject`: the declaration the definition was built from (labels, descriptions, enum values and field kinds for `schema.get`), and the column filters whose `eq` is not served by an
   * index, each with its reason (a custom table's index shapes are fixed by P1, so the cost is derived from the declaration, not stated in `filter-costs.ts`).
   */
  readonly declaration?: ObjectDeclaration
  readonly statedFilterCosts?: readonly { readonly filter: string; readonly reason: string }[]
  /** [[CORE949]] D5: the sorts of a custom object or an extended built-in whose plan needs a temporary sort, derived from the declaration; `schema.get` reads them beside `STATED_SORT_COSTS`. */
  readonly statedSortCosts?: readonly { readonly sort: string; readonly reason: string }[]
  /**
   * [[CORE559]] D1: set only on a built-in that carries extension fields (`extendDefinition`): the declarations of its `<name>__c` columns (kind, label, description, enum values), for `schema.get`. The definition then carries its own
   * `columnKinds` (core plus extension), so no generic path reads `COLUMN_KINDS` for it.
   */
  readonly extensionFields?: Readonly<Record<string, FieldDeclaration>>
  /**
   * [[CORE130]] D3, D9: fields accepted on create and refused on update (`400 validation_error`), each with the sentence that says where
   * to change it instead (empty: none). Checked before the update schema, so the answer names the field, not "unrecognized key".
   */
  readonly createOnly?: Readonly<Record<string, string>>
  /**
   * [[CORE130]] D9, D11: columns a create stores that come from other rows, read in the same statement as the insert (the deal's pipeline,
   * the stage's kind): typed expressions per column, evaluated at commit with the reference guards, so no plan read can go stale.
   * Synchronous and DB-free; the values are `stored` (prepared) input.
   */
  readonly createComputed?: (c: {
    eb: ExpressionBuilder<StorageDatabase, T>
    qc: QueryContext
    env: PreparedEnv
    values: Values
  }) => Computed<T>
  /** Extension 1: pure normalization of a validated write; returns the column values to store. */
  readonly prepare?: SyncHook<{ values: Values; meta: WriteMeta }, Stored<T>>
  /**
   * Extension 2 (with `computed`): typed values or expressions for columns derived from the STORED row at commit
   * time (the task completion CASE). Keys are columns of the table, values are checked against the column type.
   */
  readonly computed?: (c: {
    eb: ExpressionBuilder<StorageDatabase, T>
    qc: QueryContext
    values: Values
    now: Date
  }) => Computed<T>
  /** Extension 2: extra typed predicates ANDed into update and delete. */
  readonly guards?: (eb: ExpressionBuilder<StorageDatabase, T>, env: PreparedEnv) => Expression<SqlBool>[]
  /** Extension 3: extra statements after the main write (cascades, tombstones). Synchronous. */
  readonly after?: (c: { qc: QueryContext; env: PreparedEnv; op: CrudAction; id: string }) => Step[]
  /**
   * Extension 4: whole-operation override. `resourceOperations` uses it instead of the generic operation; the
   * input is `{ after, limit, filters }` for list, the id for get and delete, the body for create and `{ id, body }` for update.
   */
  readonly override?: Partial<Record<CrudAction, (env: PreparedEnv, input: unknown) => PreparedOperation<unknown>>>
  /**
   * [[CHN857]] D4: the list takes `state`, `connected` (the default: live rows) or `disconnected` (soft-deleted rows, newest `deleted_at` first,
   * `id` descending on a tie, unless `sort` is given). A cursor belongs to its state. Only `connections` declares it; needs `deleted_at` and sorts.
   */
  readonly deletedState?: { readonly description: string }
  /** [[CORE573]] D11: a hold on update and delete (see `WriteHold`); absent on every other definition. `values` are the prepared patch (empty for a delete). */
  readonly hold?: (c: {
    qc: QueryContext
    env: PreparedEnv
    op: 'update' | 'delete'
    id: string
    values: Values
  }) => WriteHold
  /**
   * Extension 5: refusals decided from extra plan reads, after the reference checks (a company domain or an identity
   * address already taken). Synchronous and DB-free: it returns typed queries. `values` are the prepared (normalised) values.
   */
  readonly conflicts?: (c: {
    qc: QueryContext
    env: PreparedEnv
    op: 'create' | 'update'
    id: string | null
    values: Values
  }) => readonly Conflict[]
}

type Output<S extends z.ZodRawShape> = z.output<z.ZodObject<S>> extends infer O extends { id: string } ? O : never

/** Validates a definition. The record's shape is checked against the table at the call site (`RecordShape`). */
export function definePreparedResource<
  T extends Table,
  S extends z.ZodRawShape & RecordShape<T, S, E, D, F> & { id: z.ZodType<string> },
  E extends EmbedMap = {},
  D extends DerivedMap = {},
  const F extends string = never,
>(
  def: Omit<PreparedResource<T, Output<S>>, 'record' | 'embed' | 'derived' | 'content'> & {
    readonly record: z.ZodObject<S>
    readonly embed?: EmbedInput<E>
    readonly derived?: DerivedInput<D>
    readonly content?: ContentDecl<F>
  },
): PreparedResource<T, Output<S>> {
  // The ONE reviewed cast of the definition layer: zod's conditional output type cannot be related to `Output<S>`
  // inside the generic body. Call sites are checked by `RecordShape` and proven by definition.typecheck.ts.
  const full = { ...def } as unknown as PreparedResource<T, Output<S>>
  const NAME = /^[a-z][a-z0-9_]*$/
  if (!NAME.test(full.name)) throw new Error(`invalid resource name "${full.name}"`)
  if (!(full.table in COLUMN_KINDS)) throw new Error(`table "${full.table}" has no physical schema yet (${full.name})`)
  // A table without `deleted_at` is hard-lived (agents, api_keys): it has no delete, and the generic core adds no live-row condition (CORE40 P4).
  if (!softDeletes(full)) {
    if (full.operations?.includes('delete'))
      throw new Error(`${full.name}: delete needs a deleted_at column on "${full.table}"`)
    if (!full.operations)
      (full as { operations?: readonly CrudAction[] }).operations = ['list', 'get', 'create', 'update']
  }
  for (const [column, ref] of Object.entries(full.references ?? {}) as Array<[string, ReferenceTarget | undefined]>) {
    if (!ref) continue
    const kinds = (COLUMN_KINDS as Record<string, Record<string, unknown>>)[ref.table]
    if (!kinds) throw new Error(`reference ${column} names table "${ref.table}" with no physical schema (${full.name})`)
    if (ref.live && !('deleted_at' in kinds))
      throw new Error(`reference ${column} is live but "${ref.table}" has no deleted_at (${full.name})`)
  }
  const kindsOfTable = (COLUMN_KINDS as Record<string, Record<string, unknown>>)[full.table]!
  for (const key of Object.keys(full.customFilters ?? {})) {
    if (key in kindsOfTable)
      throw new Error(`customFilters key "${key}" is a column of ${full.table}: declare it in filters (${full.name})`)
    if (key in (full.filters ?? {})) throw new Error(`customFilters key "${key}" is also in filters (${full.name})`)
  }
  for (const [field, spec] of Object.entries(full.embed ?? {})) {
    try {
      checkEmbed(spec)
    } catch (err) {
      throw new Error(`embed "${field}" (${full.name}): ${(err as Error).message}`)
    }
    if (field in kindsOfTable) throw new Error(`embed "${field}" is also a column of ${full.table} (${full.name})`)
    if (!(field in full.record.shape)) throw new Error(`embed "${field}" is not a field of the record (${full.name})`)
  }
  for (const [field, spec] of Object.entries(full.derived ?? {})) {
    if (field in kindsOfTable) throw new Error(`derived "${field}" is a column of ${full.table} (${full.name})`)
    if (field in (full.embed ?? {})) throw new Error(`derived "${field}" is also an embed (${full.name})`)
    // [[CORE130]] D8: the derived field may be filtered by a custom filter of its own name (`?status=`) - that is what `filters` declares - but a column filter may not take it.
    if (field in (full.filters ?? {}) || (field in (full.customFilters ?? {}) && !(spec.filters ?? []).includes(field)))
      throw new Error(`derived "${field}" is also a filter key (${full.name})`)
    if (!(field in full.record.shape)) throw new Error(`derived "${field}" is not a field of the record (${full.name})`)
    for (const f of spec.filters ?? [])
      if (!(f in (full.customFilters ?? {})))
        throw new Error(`derived "${field}" names filter "${f}", which is not a custom filter (${full.name})`)
  }
  for (const field of full.content?.fields ?? []) {
    if (!(field in full.record.shape)) throw new Error(`content "${field}" is not a field of the record (${full.name})`)
    if (field in (full.derived ?? {})) throw new Error(`content "${field}" is a derived field (${full.name})`)
  }
  const sorts = full.sorts ?? []
  sorts.forEach((field, i) => {
    const d = full.derived?.[field]
    if (!d) throw new Error(`sorts "${field}" is not a derived field of ${full.name}`)
    if (d.kind === 'boolean')
      throw new Error(`sorts "${field}" is a boolean derived field, which has no order (${full.name})`)
    if (sorts.indexOf(field) !== i) throw new Error(`sorts "${field}" is listed twice (${full.name})`)
  })
  if (sorts.length > 0) {
    for (const key of ['sort', 'order']) {
      if (key in (full.filters ?? {}) || key in (full.customFilters ?? {}))
        throw new Error(`"${key}" is a parameter of a sorted list and cannot also be a filter (${full.name})`)
    }
  }
  if (full.associable) {
    const kinds = (COLUMN_KINDS as Record<string, Record<string, unknown>>)[full.table]!
    if (!('id' in kinds)) throw new Error(`${full.name}: an associable table needs an id column`)
    if (!/^[a-z][a-z0-9_]*$/.test(full.table))
      throw new Error(`${full.name}: an associable table name must be a lowercase identifier`)
  }
  if (full.agentWritable) {
    const known = new Set([...Object.keys(full.create?.shape ?? {}), ...Object.keys(full.update?.shape ?? {})])
    for (const f of full.agentWritable)
      if (!known.has(f)) throw new Error(`agentWritable names unknown field "${f}" (${full.name})`)
  }
  return full
}

/**
 * [[CORE329]] P4: the list grammar of a control-plane table (list parameters, sorts, filters, request and response shapes), with no binding to a CRM table type. `columnKinds` names every sortable or filterable column
 * and its kind (never a secret column); the record's keys must be among them. The ONE cast: `table` is not a CRM table, so the definition cannot be used for anything that reads the CRM database; its callers
 * (`api_keys.list` and `get`) are control operations that never run the generated statements.
 */
export function defineGrammarResource<
  K extends Readonly<Record<string, ColumnKind>>,
  S extends z.ZodRawShape & { [F in keyof S]: F extends keyof K ? S[F] : never } & { id: z.ZodType<string> },
>(
  def: Omit<
    PreparedResource<Table, Output<S>>,
    'record' | 'embed' | 'derived' | 'table' | 'filters' | 'columnKinds' | 'surface'
  > & {
    readonly surface: Surface
    readonly table: string
    readonly columnKinds: K
    readonly record: z.ZodObject<S>
    readonly filters?: { readonly [C in keyof K]?: Filter }
  },
): PreparedResource<Table, Output<S>> {
  if (!/^[a-z][a-z0-9_]*$/.test(def.name)) throw new Error(`invalid resource name "${def.name}"`)
  return { ...def } as unknown as PreparedResource<Table, Output<S>>
}

/** The column kinds of a definition's table: its own for a grammar-only definition, else the CRM's `COLUMN_KINDS` ([[CORE329]] P4). */
export const columnKindsOf = (def: { table: Table; columnKinds?: Readonly<Record<string, ColumnKind>> }) =>
  def.columnKinds ?? (COLUMN_KINDS[def.table] as Readonly<Record<string, ColumnKind>>)

/** Whether rows of the definition's table are soft-deleted: it has a `deleted_at` column (CORE40 P4). */
export const softDeletes = (def: { table: Table; columnKinds?: Readonly<Record<string, ColumnKind>> }): boolean =>
  'deleted_at' in columnKindsOf(def)

/** The definition's table as a physical table: `definePreparedResource` rejected any other at creation. */
export const physicalTable = (def: { table: Table }): PhysicalTable => def.table as PhysicalTable

export type { PublicColumn }
