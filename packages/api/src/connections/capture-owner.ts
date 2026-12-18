// [[CHN1069]] D13 (1066.24, 1069.8): capture has one owner per account, the account being a connection's own identity. A "live" owner is any connection with `deleted_at` NULL,
// whatever its status, so a `reauth_required` or `suspended` one still owns capture. A built-in (Google) connection always captures; a connector's does when its stored
// `capabilities` hold `capture`. Both sides use these pieces: `connections.create` refuses a second capture owner, and Google's connect refuses a mailbox a connector captures.
import { sql, type Expression, type SqlBool } from 'kysely'
import { defineOperation, readMaybe, unit, type PreparedOperation, type QueryContext } from '@vibase/storage'

/** The live own `email` identity of an address, as a scalar: NULL while the address has none yet. */
export const identityOfAddress = (address: string): Expression<string> =>
  sql<string>`(select "identities"."id" from "identities" where "identities"."kind" = 'email' and "identities"."value" = ${address} and "identities"."deleted_at" is null)`

const capturesPredicate = (only: 'any' | 'connector'): Expression<SqlBool> =>
  only === 'any'
    ? sql<SqlBool>`("connections"."connector" is null or exists (select 1 from json_each("connections"."capabilities") where value = 'capture'))`
    : sql<SqlBool>`("connections"."connector" is not null and exists (select 1 from json_each("connections"."capabilities") where value = 'capture'))`

/** The live connections on an address that capture: any kind (a connector connecting with capture) or a connector's only (Google's callback). */
export const captureOwners = (qc: QueryContext, address: string, only: 'any' | 'connector') =>
  qc.db
    .selectFrom('connections')
    .select(['connections.id', 'connections.provider', 'connections.connector'])
    .where('connections.deleted_at', 'is', null)
    .where(sql<SqlBool>`"connections"."identity_id" = ${identityOfAddress(address)}`)
    .where(capturesPredicate(only))

/** The commit-time form of the guard: true when nothing live on the address captures. Invariant 3: a `NOT EXISTS` in the unit, never a caught unique violation. */
export const noCaptureOwner = (qc: QueryContext, address: string, only: 'any' | 'connector'): Expression<SqlBool> =>
  sql<SqlBool>`not exists ${captureOwners(qc, address, only)}`

export interface CaptureOwner {
  id: string
  provider: string
  connector: string | null
}

/** What the callback asks before it seals a credential: the connector connection that already captures this mailbox, or null. */
export function connectorCaptureOwnerOperation(address: string): PreparedOperation<CaptureOwner | null> {
  return defineOperation<CaptureOwner | null>({
    name: 'connections.connect_capture_owner',
    mutates: false,
    reads: (qc) => ({ owner: readMaybe(captureOwners(qc, address, 'connector').limit(1)) }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('owner')
          return row
            ? {
                id: String(row.id),
                provider: String(row.provider),
                connector: row.connector === null ? null : String(row.connector),
              }
            : null
        },
      }),
  })
}

/** [[CHN1069]] D13: the mailbox is captured by a connector's connection, so Google's connect captured nothing. Nothing was written. */
export class CaptureOwned extends Error {
  override name = 'CaptureOwned'
  constructor() {
    super('a connector connection already captures this mailbox')
  }
}
