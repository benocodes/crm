// [[CHN1071]] D22: a connector's `disconnected(connection, host)` runs once, after the unit that disconnected one of its connections has committed (the `after` stage of `connections.delete`, which `connections.purge`'s request
// runs too). A throw is logged by the connector's name, never its message, and never undoes the disconnect.
import { sql } from 'kysely'
import { defineOperation, readMaybe, unit, type PreparedOperation, type Row } from '@vibase/storage'
import type { ConnectorHostApi } from '../connectors/host.js'
import type { TenantOperation } from '../registry.js'
import type { InstalledConnector } from './installed.js'

const TOLD = Symbol('connection to tell')
interface Told {
  readonly [TOLD]: true
  inner: unknown
  connector: InstalledConnector
  connection: { id: string; account_id: string; capabilities: string[] }
}
const isTold = (v: unknown): v is Told => typeof v === 'object' && v !== null && TOLD in v

export function withDisconnected(
  op: TenantOperation,
  connectors: readonly InstalledConnector[],
  hostFor: ((connector: InstalledConnector) => ConnectorHostApi) | undefined,
): TenantOperation {
  if (!connectors.some((c) => typeof c.disconnected === 'function')) return op
  return {
    ...op,
    prepare: async (env, input, ctx) => {
      const inner = (await op.prepare(env, input, ctx)) as PreparedOperation<unknown>
      const id = String((input.params as { id: string }).id).toLowerCase()
      // Read before the unit: after it the connection is gone from the live set.
      const row = await ctx?.read(
        defineOperation<Row | null>({
          name: 'connections.disconnected.read',
          mutates: false,
          reads: (qc) => ({
            c: readMaybe(
              sql<Row>`select c.connector, c.account_id, c.capabilities from connections c where c.id = ${id} and c.deleted_at is null and c.connector is not null`.compile(
                qc.db,
              ),
            ),
          }),
          build: (found) => unit({ steps: [], events: [], decode: () => found.maybe('c') }),
        }),
      )
      const connector = row ? connectors.find((c) => c.id === row.connector) : undefined
      if (!row || !connector || typeof connector.disconnected !== 'function') return inner
      const capabilities = typeof row.capabilities === 'string' ? (JSON.parse(row.capabilities) as string[]) : []
      return defineOperation<unknown>({
        name: inner.name,
        mutates: true,
        reads: (qc) => inner.reads(qc),
        build: (found, qc) => {
          const built = inner.build(found, qc)
          return {
            ...built,
            decode: (rows, f) =>
              ({
                [TOLD]: true,
                inner: built.decode(rows, f),
                connector,
                connection: { id, account_id: String(row.account_id), capabilities },
              }) satisfies Told,
          }
        },
      })
    },
    after: async (value, ctx) => {
      if (!isTold(value)) return op.after ? op.after(value, ctx) : value
      const out = op.after ? await op.after(value.inner, ctx) : value.inner
      try {
        await (value.connector.disconnected as (c: unknown, h?: unknown) => unknown)(
          value.connection,
          hostFor?.(value.connector),
        )
      } catch (err) {
        console.error(
          `[connector] ${value.connector.id}: disconnected failed (${err instanceof Error ? err.name : 'error'})`,
        )
      }
      return out
    },
  }
}
