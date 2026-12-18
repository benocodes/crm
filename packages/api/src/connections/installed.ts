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
  /** Present when the connector declares `inject` (D19): what `schema.get` lists as `injectable`. */
  readonly inject?: unknown
  /** CHN1070 D18: which of the provider's events this connector claims (the kit's `Claim`); routed by the composition's `route`. */
  readonly receives?: unknown
  /** CHN1070 D18: called as `handle(event, host)` with the host bound to this connector. */
  readonly handle?: (...args: never[]) => unknown
}
