import type { FilterEntry, FilterSpecs } from './filters.js'
import type { AggregateMethod, AggregateShape } from './typing.js'

/** What the generator and the client share: the operation map (types) and the operation table (data), DX603 D5 and D12. */

/** One operation of a map: its member names, its flat arguments, its result and whether it pages or may be proposed. */
export interface OperationShape {
  /** The client namespace (`deals`, `actionRequests`): the operation id's first part, camelCased (D4). */
  namespace: string
  /** The method name in that namespace (`moveStage`). Never `all` or `propose`. */
  method: string
  /** The flat arguments: path, query and body fields in one object (D5). */
  args: object
  /** The success result as the wire carries it: the parsed JSON body, `undefined` for a 204, `Response` for a binary one. */
  result: unknown
  /** A paginated operation's item type (`data[number]`); absent otherwise. */
  item?: unknown
  proposable: boolean
  paginated: boolean
  /**
   * DX993 D2: the scope the operation requires (`null`: the authority is the target's), from the document's `x-vibase-scope`. Absent in a map
   * generated before it, whose operations then go unchecked by `@vibase/automation`. Types only: the runtime table does not carry it.
   */
  scope?: string | null
  /** DX993 D2: a second scope that also passes the gate (today `blocked_senders` writes, `connections:write`). */
  also_scope?: string
  /**
   * DX1035 D9: the operation's column filters, name to `[kind, operators]`, the spec its `args` are typed with. Absent in a map generated before it, whose
   * events then have no typed `where`/`becomes` in `@vibase/automation`. Types only: the runtime table carries the same as `filters`.
   */
  filters?: FilterSpecs
  /** An aggregate operation's field lists, kinds and money fields (DX616 D2); absent on every other operation. */
  aggregate?: AggregateShape
}

/** The map: operation id to its shape. The generator writes `BuiltInOperations` as a type alias (an interface has no index signature, so it would not satisfy this); DX604 writes a per-workspace one. */
export type OperationMap = { [operationId: string]: OperationShape }

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type FieldPlace = 'path' | 'query' | 'body'

/** One row of the runtime table: where the operation lives and where each argument goes. */
export interface OperationEntry<O extends OperationShape = OperationShape> {
  readonly namespace: O['namespace']
  readonly method: O['method']
  readonly http: HttpMethod
  /** The path template, `{name}` for a path field: `/api/v1/deals/{id}`. */
  readonly path: string
  /** Every declared argument and where it goes. A name not listed goes to the body when the operation has one. */
  readonly fields: Readonly<Record<string, FieldPlace>>
  /** Whether the operation has a JSON request body. */
  readonly body: boolean
  /** `json` the parsed body, `empty` a 204 (resolves undefined), `binary` the checked `Response`. */
  readonly output: 'json' | 'empty' | 'binary'
  readonly paginated: O['paginated']
  readonly proposable: O['proposable']
  /** Query parameters that are column filters (`x-vibase-filter`): their kind and operators. */
  readonly filters: Readonly<Record<string, FilterEntry>>
  /** An aggregate operation's list parameters (`sum`, `group_by`, ...): an array is sent comma-joined, an empty one refused (DX616 D5). */
  readonly aggregateParams?: readonly string[]
}

/** The runtime table, typed by the map it was generated with, so `createClient` infers the map from it. */
export type OperationTable<Ops extends OperationMap> = { readonly [K in keyof Ops]: OperationEntry<Ops[K]> }

/**
 * The runtime event table, typed by the event map it was generated with (DX990 D6): each event type's two halves, and (DX1035 D10) the operation id of its
 * resource's list, `L` being the generated map from event type to that id. A type with no list has no `list`; `L` is empty for a table generated before D10.
 */
export type EventTable<M, L extends { [K in keyof L]: string } = Record<never, never>> = {
  readonly [K in keyof M]: {
    readonly resource_type: K extends `${infer R}.${string}` ? R : string
    readonly action: K extends `${string}.${infer A}` ? A : string
  } & (K extends keyof L ? { readonly list: L[K] } : unknown)
}

export interface CallOptions {
  signal?: AbortSignal
}

/** A method: the flat arguments (omitted when none is required) and an optional `{ signal }`. */
export type Method<O extends OperationShape> = O extends { aggregate: infer S extends AggregateShape }
  ? AggregateMethod<O['args'], S>
  : Record<never, never> extends O['args']
    ? (args?: O['args'], options?: CallOptions) => Promise<O['result']>
    : (args: O['args'], options?: CallOptions) => Promise<O['result']>

/** `action_requests.create` in a map: where `.propose` sends, and the source of the proposal fields and the record type. */
type CreateOf<Ops extends OperationMap> = Ops extends { 'action_requests.create': infer C extends OperationShape }
  ? C
  : never

/** The proposal fields of `.propose` (`reason` required): `action_requests.create`'s body without `operation` and `arguments`. */
export type Proposal<Ops extends OperationMap> = Omit<CreateOf<Ops>['args'], 'operation' | 'arguments'>

/** The record `.propose` resolves to: the created action request with `operation` narrowed to the id and `arguments` typed (DX608 D11). */
export type ActionRequest<Ops extends OperationMap, Id extends keyof Ops> = Omit<
  CreateOf<Ops>['result'],
  'operation' | 'arguments'
> & { operation: Id; arguments: Ops[Id]['args'] }

export type All<O extends OperationShape> =
  Record<never, never> extends O['args']
    ? (args?: O['args'], options?: CallOptions) => AsyncIterable<O['item']>
    : (args: O['args'], options?: CallOptions) => AsyncIterable<O['item']>

export type Propose<Ops extends OperationMap, K extends keyof Ops> = (
  args: Ops[K]['args'],
  proposal: Proposal<Ops>,
  options?: CallOptions,
) => Promise<ActionRequest<Ops, K>>

/** A method; `.all` on a paginated operation, `.propose` on a proposable one (DX608 D10, D11). */
export type Member<Ops extends OperationMap, K extends keyof Ops> = Method<Ops[K]> &
  (Ops[K]['paginated'] extends true ? { all: All<Ops[K]> } : unknown) &
  (Ops[K]['proposable'] extends true ? { propose: Propose<Ops, K> } : unknown)

/** The client: one namespace per resource prefix, one method per operation. */
export type Client<Ops extends OperationMap> = {
  [N in Ops[keyof Ops]['namespace']]: {
    [K in keyof Ops as Ops[K]['namespace'] extends N ? Ops[K]['method'] : never]: Member<Ops, K>
  }
}

/** A credential: the token, or a function called before every request; `null` means signed out (D6). */
export type Auth = string | (() => string | null | Promise<string | null>)

export interface ClientOptions<Ops extends OperationMap> {
  /** The deployment's origin, `https://api.acme.example`. Required: one deployment per organisation. */
  url: string
  auth: Auth
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
  /** The operation table; defaults to the built-ins. Passing a generated table infers the map. */
  operations?: OperationTable<Ops>
}
