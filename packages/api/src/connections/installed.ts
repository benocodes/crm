// [[CHN1069]] D12, D20 (1069.2, 1069.3): what core needs of an installed connector. The kit's `ConnectorDeclaration` satisfies it structurally; core reads `connect` as an untyped
// handler and parses its answer at runtime (CHN1070 types the handler signatures once the deploy side has merged), so this module imports nothing from `@vibase/connector`.
export interface InstalledConnector {
  readonly id: string
  readonly provider: { readonly id: string }
  readonly channels: readonly string[]
  readonly capabilities: readonly string[]
  /** Called as `connect({ address, capabilities })`; its answer is parsed by `connections.create`. */
  readonly connect: (...args: never[]) => unknown
  /** Present when the connector declares `inject` (D19): what `schema.get` lists as `injectable`. */
  readonly inject?: unknown
}
