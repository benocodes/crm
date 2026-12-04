// Test support ([[CHN870]]): a connected (or disconnected) mailbox in a composed Worker's two databases, with an alias and a stored credential. Its
// own addresses are seeded directly: nothing is read from Google.
import { uuidv7 } from '@vibase/storage'
import type { D1Like } from '@vibase/storage-d1'
import { credentialStoreFor } from '../compose.js'

export interface SeededMailbox {
  /** The connection rows, oldest first. */
  ids: string[]
  address: string
  /** Another own address of the same mailbox: never the one a purge asks for. */
  alias: string
}

const AT = '2026-11-01T00:00:00.000Z'

export async function seedMailbox(
  dbs: { d1: D1Like; control: D1Like },
  options: { ownerId: string; address: string; rows?: readonly ('live' | 'disconnected')[] },
): Promise<SeededMailbox> {
  const { ownerId, address, rows = ['live'] } = options
  const alias = `alias.${address}`
  const identity = uuidv7()
  const run = (sql: string, ...values: unknown[]) =>
    dbs.d1
      .prepare(sql)
      .bind(...values)
      .run()
  for (const [id, value] of [
    [identity, address],
    [uuidv7(), alias],
  ] as const)
    await run(
      "insert into identities (id, kind, value, contact_id, own, created_by, created_at, updated_at) values (?, 'email', ?, null, 1, ?, ?, ?)",
      id,
      value,
      ownerId,
      AT,
      AT,
    )
  const ids: string[] = []
  for (const [i, state] of rows.entries()) {
    const id = uuidv7()
    const at = `2026-11-0${i + 2}T00:00:00.000Z`
    ids.push(id)
    await run(
      "insert into connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, deleted_at) values (?, 'google', ?, ?, ?, 'active', '[]', ?, ?, ?, ?, ?)",
      id,
      identity,
      ownerId,
      `sub-${address}`,
      at,
      ownerId,
      at,
      at,
      state === 'live' ? null : at,
    )
    if (state !== 'live') continue
    await credentialStoreFor({ CONTROL_DB: dbs.control }).insert({
      id: uuidv7(),
      connectionId: id,
      sealed: 'sealed',
      keyVersion: 1,
      createdBy: ownerId,
      createdAt: AT,
    })
  }
  return { ids, address, alias }
}
