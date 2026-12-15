// The types of an automation (DX991 D2, D4, D7). Types only: nothing here is emitted.
import type {
  All,
  EventTable,
  Filter,
  FilterSpecs,
  Method,
  OperationMap,
  OperationShape,
  OperationTable,
  Propose,
} from '@vibase/sdk'
import type { WorkflowEvent } from 'cloudflare:workers'

/** The slice of a Cloudflare Workflow binding the receiver uses (`Workflow<unknown>` satisfies it). */
export interface WorkflowBinding {
  create(options: { id: string; params: unknown }): Promise<unknown>
  get(id: string): Promise<unknown>
}

/** The bindings of an automation's Worker: the three the deploy sets (DX992 D11) and the Workflow binding it declares. */
export interface AutomationEnv {
  VIBASE_URL: string
  /** The automation's agent key. It is only ever sent as a bearer token by `automation.client(env)`. */
  VIBASE_API_KEY: string
  /** The `whsec_...` secret of the automation's webhook subscription. */
  WEBHOOK_SECRET: string
  AUTOMATION: WorkflowBinding
}

/** What `client(env)` reads. */
export type ClientEnv = Pick<AutomationEnv, 'VIBASE_URL' | 'VIBASE_API_KEY'>

/** The events of the types `on` names: a union told apart by `type`. */
export type EventsOn<M, On extends readonly string[]> = M[Extract<On[number], keyof M>]

/** The filter specs (name to `[kind, operators]`) of the list operation the link map `L` names for event type `T`; none when the type has no list or the map no `filters`. */
type FiltersOfType<Ops extends OperationMap, L, T> = T extends keyof L
  ? L[T] extends keyof Ops
    ? Ops[L[T]] extends { filters: infer F extends FilterSpecs }
      ? F
      : Record<never, never>
    : Record<never, never>
  : Record<never, never>

/** One spec per type in `On`, as a union: its `keyof` is then the fields every type's list filters by. */
type FiltersOn<Ops extends OperationMap, L, On extends readonly string[]> = On[number] extends infer T
  ? T extends string
    ? FiltersOfType<Ops, L, T>
    : never
  : never

type KindOf<F, N extends PropertyKey> = N extends keyof F
  ? F[N] extends readonly [infer K, string]
    ? K
    : never
  : never
type OperatorsOf<F, N extends PropertyKey> = N extends keyof F
  ? F[N] extends readonly [string, infer O]
    ? O
    : never
  : never
/** The intersection of what each member of the union `F` says about field `N` (the parameters of a union of functions meet). */
type Meet<Fns> = [Fns] extends [(x: infer I) => void] ? I : never
type KindFns<F, N extends PropertyKey> = F extends unknown ? (x: KindOf<F, N>) => void : never
type OperatorFns<F, N extends PropertyKey> = F extends unknown ? (x: OperatorsOf<F, N>) => void : never

/**
 * DX1035 D9, D10: what `where` and `becomes` take. A field must be a column filter of the list operation of every type in `on`; its kind and operators are
 * the ones all of those lists give it, so an operator one of them lacks, or an operand of the wrong type, is a type error. A map generated before D10 links no
 * list, which leaves no field.
 */
export type ConditionsOn<Ops extends OperationMap, L, On extends readonly string[]> =
  FiltersOn<Ops, L, On> extends infer F
    ? [keyof F & string] extends [never]
      ? Record<string, never>
      : {
          [N in keyof F & string]?: Filter<Meet<KindFns<F, N>> & string, Meet<OperatorFns<F, N>> & string>
        }
    : never

/** Every scope a map names: each operation's `scope` and `also_scope`. `never` for a map generated before DX993. */
type DeclaredScopes<Ops extends OperationMap> = {
  [K in keyof Ops]:
    | (Ops[K] extends { scope: infer S extends string } ? S : never)
    | (Ops[K] extends { also_scope: infer A extends string } ? A : never)
}[keyof Ops]

/** `<resource>:request_approval` for each resource with a proposable operation (the registry's `declaredScopes()`, read from the map). */
type ProposalScopes<Ops extends OperationMap> = {
  [K in keyof Ops]: Ops[K] extends { proposable: true; scope: `${infer R}:${string}` } ? `${R}:request_approval` : never
}[keyof Ops]

/**
 * DX993 D3: the scopes an agent can hold on this map (`events:read` always), which `scopes` is checked against. `string` for a map that carries no
 * scopes, so a map generated before DX993 checks nothing.
 */
export type ScopeOf<Ops extends OperationMap> = [DeclaredScopes<Ops>] extends [never]
  ? string
  : DeclaredScopes<Ops> | ProposalScopes<Ops> | 'events:read'

/** DX993 D4: what a list without `events:read` is missing; the key is the message the compiler prints. */
export interface MissingEventsRead {
  readonly 'scopes must include events:read: without it no event is delivered': never
}
/** The check on `scopes`: the list itself when it holds `events:read`, a type no list satisfies otherwise. */
export type RequireEventsRead<Scopes extends readonly string[]> = 'events:read' extends Scopes[number]
  ? unknown
  : { scopes: Scopes & MissingEventsRead }

/** The server's closure of a declared list (`closeScopes`): `write` holds `request_approval`, `read` holds `read_metadata`. */
export type Granted<S extends string> =
  | S
  | (S extends `${infer R}:write` ? `${R}:request_approval` : never)
  | (S extends `${infer R}:read` ? `${R}:read_metadata` : never)

type Allowed<O extends OperationShape, G extends string> = O extends { scope: infer S extends string }
  ? [S] extends [G]
    ? true
    : O extends { also_scope: infer A extends string }
      ? [A] extends [G]
        ? true
        : false
      : false
  : true

/** What a call outside the grant is: a value that cannot be called and says which scope to add (DX993 D5). */
export interface MissingScope<S extends string> {
  readonly 'missing scope': S
}

type ProposeAllowed<O extends OperationShape, G extends string> = O extends {
  proposable: true
  scope: `${infer R}:${string}`
}
  ? `${R}:request_approval` extends G
    ? true
    : false
  : O extends { proposable: true }
    ? true
    : false

type ScopedMember<Ops extends OperationMap, K extends keyof Ops, G extends string> = (Allowed<Ops[K], G> extends true
  ? Method<Ops[K]> & (Ops[K]['paginated'] extends true ? { all: All<Ops[K]> } : unknown)
  : MissingScope<Ops[K] extends { scope: infer S extends string } ? S : string>) &
  (ProposeAllowed<Ops[K], G> extends true ? { propose: Propose<Ops, K> } : unknown)

/**
 * DX993 D5, D6: the SDK client narrowed by the declared scopes, closed as the server closes them. Members outside the grant are kept but
 * cannot be called, and `.propose` follows `<resource>:request_approval`. Types only: the object is the SDK's.
 */
export type ScopedClient<Ops extends OperationMap, G extends string> = {
  [N in Ops[keyof Ops]['namespace']]: {
    [K in keyof Ops as Ops[K]['namespace'] extends N ? Ops[K]['method'] : never]: ScopedMember<Ops, K, G>
  }
}

declare const eventsBrand: unique symbol

/** What `defineAutomation` returns: the declaration, and the Worker's request handler too. */
export interface AutomationDeclaration<
  M,
  Ops extends OperationMap,
  On extends readonly string[],
  Scopes extends readonly string[],
> {
  readonly kind: 'vibase.automation'
  readonly version: 1
  readonly on: On
  readonly scopes: Scopes
  /** DX1035 D9a: the subscription's `where`, in the wire form (field to its condition strings); absent when the file declares none. */
  readonly where?: Readonly<Record<string, readonly string[]>>
  /** DX1035 D9a: the subscription's `becomes`, in the wire form; absent when the file declares none. */
  readonly becomes?: Readonly<Record<string, readonly string[]>>
  fetch(request: Request, env: AutomationEnv): Promise<Response>
  client(env: ClientEnv): ScopedClient<Ops, Granted<Scopes[number]>>
  /** Type only, never present at run time: carries the events of `on` to `AutomationEvent`. */
  readonly [eventsBrand]?: EventsOn<M, On>
}

export interface AutomationConfig<
  M,
  Ops extends OperationMap,
  L extends { [K in keyof L]: string },
  On extends readonly (keyof M & string)[],
  Scopes extends readonly string[],
> {
  /** The event types that start a run, each `<resource>.<action>`: at least one, none repeated. */
  on: On
  /** The scopes of the automation's agent, as the owner reads them in the file; DX992 grants exactly this list. */
  scopes: Scopes
  /**
   * DX1035 D9: the conditions the event record (after, or before for a delete) must meet, by the column filters of the list operation of each type in `on`
   * (`{ amount_minor: { gte: 10_000_000 } }`). The subscription holds them: Vibase sends only the events that meet them.
   */
  where?: ConditionsOn<Ops, L, On>
  /** DX1035 D9: the conditions on what the event changes to (`after`, with `before` failing them), same fields and forms as `where`. */
  becomes?: ConditionsOn<Ops, L, On>
  /** A workspace's event table from `vibase gen types` (`workspaceEvents`); the built-in events by default. */
  events?: EventTable<M, L>
  /** A workspace's operation table (`workspaceOperations`); the built-in operations by default. */
  operations?: OperationTable<Ops>
}

/** The Workflow event `run` receives: its `payload` is the Vibase event, `payload.type` narrows `before` and `after`. */
export type AutomationEvent<D> = D extends { readonly [eventsBrand]?: infer E } ? WorkflowEvent<NonNullable<E>> : never

/** The payload type of a declaration (the base class's parameter). */
export type AutomationPayload<D> = AutomationEvent<D> extends WorkflowEvent<infer P> ? P : never
