// [[CHN1069]] D12, D20 (1069.2, 1069.3): what core needs of an installed connector. The kit's `ConnectorDeclaration` satisfies it structurally; core reads `connect` as an untyped
// handler and parses its answer at runtime (CHN1070 types the handler signatures once the deploy side has merged), so this module imports nothing from `@vibase/connector`.
export interface InstalledConnector {
  readonly id: string
  readonly provider: {
    readonly id: string
    /** CHN1070 D18: present when the provider receives webhooks on `/connectors/<provider>/*`; answers `{ events }` or `{ refused }`, parsed at runtime. */
    readonly ingress?: (...args: never[]) => unknown
  }
  readonly channels: readonly string[]
  readonly capabilities: readonly string[]
  /** Called as `connect({ address, capabilities })`; its answer is parsed by `connections.create`. */
  readonly connect: (...args: never[]) => unknown
  /** Present when the connector declares `inject` (D19): what `schema.get` lists as `injectable`; called as `inject(input, host)` by `messages.inject`. */
  readonly inject?: unknown
  /** CHN1070 D18: which of the provider's events this connector claims (the kit's `Claim`); routed by the composition's `route`. */
  readonly receives?: unknown
  /** CHN1070 D18: called as `handle(event, host)` with the host bound to this connector. */
  readonly handle?: (...args: never[]) => unknown
  /** CHN1071 D21: called as `send({ connection_id, post, client_ref }, host)`; its answer is the rail's `DispatchOutcome`, parsed at runtime. */
  readonly send?: (...args: never[]) => unknown
  /** CHN1071 D21: called as `reconcile({ connection_id, post, client_ref }, host)` after an `unknown` outcome; the rail's `ReconcileOutcome`. */
  readonly reconcile?: (...args: never[]) => unknown
  /** CHN1071 D22: called as `disconnected(connection, host)` once, after the unit that disconnected one of this connector's connections has committed. */
  readonly disconnected?: (...args: never[]) => unknown
  /** CHN1072 D9: the Workflow classes the connector brings, by key; the host answers a key it holds, and core wraps each class into the Worker's exports. */
  readonly workflows?: Readonly<Record<string, unknown>>
  /** CHN1072 D9 (1072.4): the connector's schedule; `run` is called as `run(host)` by core's per-minute tick when the scheduled minute divides by `every_minutes`. */
  readonly tick?: { readonly every_minutes: number; readonly run: (...args: never[]) => unknown }
}
