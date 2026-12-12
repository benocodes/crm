// The types of an automation (DX991 D2, D4, D7). Types only: nothing here is emitted.
import type { Client, EventTable, OperationMap, OperationTable } from '@vibase/sdk'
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
  readonly when?: (event: EventsOn<M, On>) => boolean
  fetch(request: Request, env: AutomationEnv): Promise<Response>
  client(env: ClientEnv): Client<Ops>
  /** Type only, never present at run time: carries the events of `on` to `AutomationEvent`. */
  readonly [eventsBrand]?: EventsOn<M, On>
}

export interface AutomationConfig<
  M,
  Ops extends OperationMap,
  On extends readonly (keyof M & string)[],
  Scopes extends readonly string[],
> {
  /** The event types that start a run, each `<resource>.<action>`: at least one, none repeated. */
  on: On
  /** The scopes of the automation's agent, as the owner reads them in the file; DX992 grants exactly this list. */
  scopes: Scopes
  /** Which of those events this automation is about: false starts no run. A pure, synchronous predicate on the event alone. */
  when?: (event: EventsOn<M, On>) => boolean
  /** A workspace's event table from `vibase gen types` (`workspaceEvents`); the built-in events by default. */
  events?: EventTable<M>
  /** A workspace's operation table (`workspaceOperations`); the built-in operations by default. */
  operations?: OperationTable<Ops>
}

/** The Workflow event `run` receives: its `payload` is the Vibase event, `payload.type` narrows `before` and `after`. */
export type AutomationEvent<D> = D extends { readonly [eventsBrand]?: infer E } ? WorkflowEvent<NonNullable<E>> : never

/** The payload type of a declaration (the base class's parameter). */
export type AutomationPayload<D> = AutomationEvent<D> extends WorkflowEvent<infer P> ? P : never
