import type { InstalledConnector } from '../connections/installed.js'
import { COLUMN_KINDS } from '@vibase/storage'
import type { AnyResource } from '../registry.js'
import { resourceOperations } from '../registry.js'
import { formatScope } from '../scopes.js'
import { fullPath } from '../surfaces.js'
import { STATED_SORT_COSTS } from '../storage/sort-costs.js'
import { describeColumnFilter, operatorsFor } from '../storage/column-filters.js'
import { bagColumnDescription } from '../storage/additional-props.js'
import { aggregateDocument } from '../storage/aggregate.js'
import { STATED_FILTER_COSTS } from '../storage/filter-costs.js'
import { crudActions, readActionOf, resourcePath, scopeResourceOf } from '../resources/define.js'
import { ASSOCIATION_RELATIONS } from '../vocabularies.js'
import { AUTH_TABLE_PREFIX, CATALOG, HIDDEN_TABLES, defaultLabel, type Catalog } from './catalog.js'
import type { SchemaDocument } from './document.js'
import { KEY_SUFFIX } from '../custom/declaration.js'

// API63 D10-D14: a pure builder. The rows are what `pragma_table_info` / `pragma_foreign_key_list` return for each table;
// the definitions and the catalog add the meaning. No database, no clock.

export interface ColumnRow {
  table_name: string
  cid: number
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}
export interface ForeignKeyRow {
  table_name: string
  id: number
  seq: number
  ref_table: string
  from: string
  to: string | null
  on_delete: string
}
export interface BuildInput {
  columns: readonly ColumnRow[]
  foreignKeys: readonly ForeignKeyRow[]
  resources: readonly AnyResource[]
  catalog?: Catalog
  kinds?: Record<string, Record<string, string>>
  hidden?: readonly string[]
  /** [[CORE187]] D16: the `(list, sort)` pairs whose plan needs a temporary sort; every other sort is indexed. */
  statedCosts?: readonly { readonly list: string; readonly sort: string }[]
  /** [[CORE201]] D12: the `(list, filter)` pairs whose `eq` plan is not served by an index; every other column filter is indexed. */
  statedFilterCosts?: readonly { readonly list: string; readonly filter: string }[]
  /** [[CHN1069]] D20: the installed connectors, listed as `connectors` (default none). */
  connectors?: readonly InstalledConnector[]
}

/** D10: how each logical kind is stored on D1. */
export const KIND_NOTES: Readonly<Record<string, string>> = {
  uuid: 'canonical lowercase UUIDv7 as TEXT',
  text: 'plain text as TEXT',
  timestamp: 'ISO-8601 UTC with milliseconds as TEXT, e.g. 2026-10-31T09:00:00.000Z',
  boolean: 'INTEGER 0 or 1',
  json: 'JSON text',
  string_array: 'JSON array of strings as TEXT',
  integer: 'INTEGER',
}

const ASSOCIATIONS_DESCRIPTION =
  'Any two records of associable tables can be linked once, undirected; list with GET /api/v1/associations?type=&id=.'

/** D14: at most one definition per table; two make the builder (and the operation factory) throw at load. */
export function resourcesByTable(defs: readonly AnyResource[]): Map<string, AnyResource> {
  const out = new Map<string, AnyResource>()
  for (const def of defs) {
    const other = out.get(def.table)
    if (other) throw new Error(`two resource definitions on table "${def.table}": ${other.name} and ${def.name}`)
    out.set(def.table, def)
  }
  return out
}

/** The allowed values of a record field when its zod schema (unwrapping nullable/optional/default) is an enum. */
function enumValues(schema: unknown): string[] | null {
  let s = schema as { def?: { type?: string; innerType?: unknown; entries?: Record<string, string> } } | undefined
  while (
    s?.def &&
    (s.def.type === 'optional' || s.def.type === 'nullable' || s.def.type === 'default' || s.def.type === 'readonly')
  )
    s = s.def.innerType as typeof s
  return s?.def?.type === 'enum' && s.def.entries ? Object.values(s.def.entries) : null
}

/** [[CORE187]] D10, D16: the sorts the list validates `sort` against (`sortKinds`, in its key order), each with the plan fact. A definition with no column sorts has none. */
function sortsOf(def: AnyResource, stated: ReadonlySet<string>) {
  return Object.entries(def.sortKinds ?? {}).map(([name, kind]) => ({
    name,
    kind,
    indexed: !stated.has(`${def.name}\u0000${name}`) && def.statedSortCosts?.some((c) => c.sort === name) !== true,
  }))
}

/**
 * [[CORE201]] D11, D12: the filters the list accepts: column filters in record field order (kind, the operators the kind allows, and the plan fact), then
 * custom filters in declaration order, which take one bare value (`kind: null`, no operators, no plan fact).
 */
function filtersOf(def: AnyResource, statedFilters: ReadonlySet<string>) {
  const column = Object.entries(def.columnFilters ?? {}).map(([name, spec]) => ({
    name,
    custom: false,
    kind: spec.kind as string | null,
    operators: [...operatorsFor(spec.kind, spec.nullable)] as string[],
    indexed: !(
      statedFilters.has(`${def.name}\u0000${name}`) || def.statedFilterCosts?.some((c) => c.filter === name) === true
    ) as boolean | null,
    description: describeColumnFilter(name, spec),
  }))
  const custom = Object.entries(def.customFilters ?? {}).map(([name, f]) => ({
    name,
    custom: true,
    kind: null as string | null,
    operators: [] as string[],
    indexed: (f.cost === undefined ? null : false) as boolean | null,
    description: [(f.schema as { description?: string }).description ?? 'Takes one value and no operators.', f.cost]
      .filter(Boolean)
      .join(' '),
  }))
  return [...column, ...custom]
}

function resourceOf(def: AnyResource, stated: ReadonlySet<string>, statedFilters: ReadonlySet<string>) {
  const actions = new Set(crudActions(def))
  const scope = scopeResourceOf(def)
  return {
    name: def.name,
    surface: def.surface,
    path: fullPath({ surface: def.surface, path: resourcePath(def) }),
    operations: resourceOperations(def).map((o) => o.name),
    read_scope: formatScope({ resource: scope, action: readActionOf(def) }),
    write_scope:
      actions.has('create') || actions.has('update') || actions.has('delete')
        ? formatScope({ resource: scope, action: 'write' })
        : null,
    sorts: sortsOf(def, stated),
    filters: filtersOf(def, statedFilters),
    ...(def.content
      ? { content: { fields: [...def.content.fields], requires: formatScope(def.content.requires) } }
      : {}),
    aggregate: def.aggregate ? aggregateDocument(def.aggregate) : null,
  }
}

const textOf = (entry: string | { label?: string; description: string } | undefined) =>
  entry === undefined
    ? { label: undefined, description: undefined }
    : typeof entry === 'string'
      ? { label: undefined, description: entry }
      : entry

function groupBy<T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const list = out.get(key(r))
    if (list) list.push(r)
    else out.set(key(r), [r])
  }
  return out
}

/** [[CORE574]] P3: columns the schema document does not list at all, not even as `exposed: false`: a fingerprint of a message's content is no business of a reader of the schema; [[CORE666]] D4: nor is the list a connector's latest sign-in approved; [[CHN858]] P3: nor is an event's scrub. */
const UNLISTED_COLUMNS: ReadonlySet<string> = new Set([
  'messages.content_sha256',
  'agents.consented_scopes',
  // [[CHN858]] P3: that an event was scrubbed is on no surface.
  'events.scrubbed_at',
])

export function buildSchemaDocument(input: BuildInput): SchemaDocument {
  const catalog = input.catalog ?? CATALOG
  const kinds = input.kinds ?? (COLUMN_KINDS as Record<string, Record<string, string>>)
  const hidden = new Set(input.hidden ?? HIDDEN_TABLES)
  const stated = new Set((input.statedCosts ?? STATED_SORT_COSTS).map((c) => `${c.list}\u0000${c.sort}`))
  const statedFilters = new Set(
    (input.statedFilterCosts ?? STATED_FILTER_COSTS).map((c) => `${c.list}\u0000${c.filter}`),
  )
  const byTable = resourcesByTable(input.resources)
  const columnsOf = groupBy(input.columns, (r) => r.table_name)
  const fksOf = groupBy(input.foreignKeys, (r) => r.table_name)
  const primaryKeyOf = (table: string): string[] =>
    [...(columnsOf.get(table) ?? [])]
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name)

  const tables = [...columnsOf.keys()]
    .filter((name) => !hidden.has(name) && !name.startsWith(AUTH_TABLE_PREFIX))
    .sort()
    .map((name) => {
      const rows = [...columnsOf.get(name)!].sort((a, b) => a.cid - b.cid)
      const text = catalog.tables[name]
      const def = byTable.get(name)
      const exposedFields = def ? (def.record.shape as Record<string, unknown>) : {}
      // [[CORE541]] D31: a table named like a custom object is one; the declaration (when a definition carries it) supplies kinds, labels, descriptions and enum values, and an undeclared one is archived.
      const custom = name.endsWith(KEY_SUFFIX)
      const declared = def?.declaration
      // [[CORE559]] D23: a definition that carries its own column kinds (a custom object, or a built-in with extension fields) is read through them; every other table through the storage inventory.
      const extended = def?.extensionFields
      const tableKinds = (custom || extended) && def ? ((def.columnKinds ?? {}) as Record<string, string>) : kinds[name]

      // Foreign keys as declared: SQLite numbers them in reverse declaration order, so the highest id is the first declared.
      const fks = [...groupBy(fksOf.get(name) ?? [], (r) => String(r.id)).values()]
        .map((group) => [...group].sort((a, b) => a.seq - b.seq))
        .sort((a, b) => b[0]!.id - a[0]!.id)
        .map((group) => {
          const refTable = group[0]!.ref_table
          const implicit = primaryKeyOf(refTable)
          return {
            columns: group.map((g) => g.from),
            references: { table: refTable, columns: group.map((g, i) => g.to ?? implicit[i] ?? '') },
            on_delete: group[0]!.on_delete,
          }
        })

      // D13: a column references T.c when a declared foreign key pairs it with c and c is a primary-key column of T.
      const referenceOf = new Map<string, { table: string; column: string }>()
      for (const fk of fks) {
        const pk = new Set(primaryKeyOf(fk.references.table))
        fk.columns.forEach((from, i) => {
          const to = fk.references.columns[i]!
          if (pk.has(to) && !referenceOf.has(from)) referenceOf.set(from, { table: fk.references.table, column: to })
        })
      }

      return {
        name,
        origin: (custom ? 'custom' : 'built_in') as 'custom' | 'built_in',
        archived: custom && !def,
        label: text?.label ?? declared?.label ?? defaultLabel(name),
        description: text?.description ?? declared?.description ?? null,
        associable: def?.associable === true,
        taggable: def?.taggable === true,
        resource: def ? resourceOf(def, stated, statedFilters) : null,
        columns: rows
          .filter((c) => !UNLISTED_COLUMNS.has(`${name}.${c.name}`))
          .map((c) => {
            const field = declared?.fields[c.name] ?? extended?.[c.name]
            const own = field ? { label: field.label, description: field.description } : textOf(text?.columns[c.name])
            return {
              name: c.name,
              type: c.type,
              kind: tableKinds?.[c.name] ?? null,
              nullable: c.notnull === 0,
              primary_key: c.pk > 0,
              default: c.dflt_value,
              label: own.label ?? defaultLabel(c.name),
              // The common bookkeeping text applies only to a table the catalog describes: an unknown table says nothing.
              description:
                c.name === 'additional_props' && def && 'additional_props' in exposedFields
                  ? bagColumnDescription(def.name)
                  : (own.description ?? (text || declared ? (catalog.common[c.name] ?? null) : null)),
              values:
                field?.kind === 'enum'
                  ? (field.values ?? null)
                  : def && !declared
                    ? enumValues(exposedFields[c.name])
                    : null,
              exposed: def ? c.name in exposedFields : false,
              references: referenceOf.get(c.name) ?? null,
            }
          }),
        // [[CORE131]] D11: derived record fields, apart from the columns; `sortable` reads the same set as the resource's `sorts` (D10).
        derived: Object.entries(def?.derived ?? {}).map(([field, d]) => {
          const own = textOf(text?.derived?.[field])
          return {
            name: field,
            kind: d.kind,
            nullable: true,
            writable: false as const,
            label: own.label ?? defaultLabel(field),
            description: own.description ?? null,
            requires: d.requires && d.requires.length > 0 ? d.requires.map(formatScope).join(', ') : null,
            filters: [...(d.filters ?? [])],
            sortable: def ? sortsOf(def, stated).some((s) => s.name === field) : false,
          }
        }),
        foreign_keys: fks,
      }
    })

  return {
    engine: 'd1',
    kinds: { ...KIND_NOTES },
    tables,
    associations: {
      table: 'associations',
      relations: [...ASSOCIATION_RELATIONS],
      associable: input.resources
        .filter((d) => d.associable)
        .map((d) => d.table)
        .sort(),
      description: ASSOCIATIONS_DESCRIPTION,
    },
    connectors: (input.connectors ?? []).map((c) => ({
      id: c.id,
      provider: c.provider.id,
      channels: [...c.channels],
      capabilities: [...c.capabilities],
      injectable: typeof c.inject === 'function',
    })),
  }
}
