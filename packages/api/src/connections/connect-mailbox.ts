// A connect across the two databases ([[CORE758]] D9, ruling 758.4), the only caller of the connect unit. The two writes are not atomic, so their order and the compensation are the guarantee:
// the credential goes to the control database first, then the CRM unit runs with the same connection id. Whatever fails, the CRM database never holds a connection without a credential; the most
// that can be left behind is a sealed row that nothing reads, or an extra newest row holding the token the person just granted. The OAuth callback calls it; so do the test kits and the local scripts.
import {
  UnitDriftError,
  defineOperation,
  execute,
  readMaybe,
  unit,
  type PreparedOperation,
  type StorageBinding,
} from '@vibase/storage'
import type { PreparedEnv } from '../storage/definition.js'
import {
  PurgeInProgress,
  connectOperation,
  purgeUnfinishedOperation,
  type ConnectInput,
  type ConnectResult,
} from './connect.js'
import { CaptureOwned, connectorCaptureOwnerOperation } from './capture-owner.js'
import type { CredentialStore } from './credential-store.js'

export interface ConnectMailboxDeps {
  binding: StorageBinding
  credentials: CredentialStore
}
export type ConnectMailboxInput = Omit<ConnectInput, 'connection_id'> & {
  /** `sealToken`'s output for the refresh token. */
  sealed: string
  key_version: number
}

/** The id of the account's live `google` connection, or null. */
function liveConnectionOperation(accountId: string): PreparedOperation<string | null> {
  return defineOperation<string | null>({
    name: 'connections.connect_target',
    mutates: false,
    reads: (qc) => ({
      live: readMaybe(
        qc.db
          .selectFrom('connections')
          .select('connections.id')
          .where('connections.provider', '=', 'google')
          .where('connections.account_id', '=', accountId)
          .where('connections.deleted_at', 'is', null),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('live')
          return row ? String(row.id) : null
        },
      }),
  })
}

/** Throws when nothing was connected: the person retries. `PurgeInProgress`: a purge of the account was queued while this connect ran ([[CHN868]] P5). */
export async function connectMailbox(
  deps: ConnectMailboxDeps,
  env: PreparedEnv,
  input: ConnectMailboxInput,
): Promise<ConnectResult> {
  const { sealed, key_version, ...connect } = input
  const identity = { kind: 'tenant' as const, actorId: env.actor.id, organizationId: env.organizationId }
  const live = (await execute(deps.binding, identity, liveConnectionOperation(connect.google_sub))).value
  const connectionId = live ?? env.newId()
  // 1. The credential. A failure here has written nothing.
  const credentialId = env.newId()
  await deps.credentials.insert({
    id: credentialId,
    connectionId,
    sealed,
    keyVersion: key_version,
    createdBy: env.actor.id,
    createdAt: env.now.toISOString(),
  })
  // 2. The CRM unit. A failure takes the row of step 1 back, by its id alone: an older credential of a live connection stays.
  let result: ConnectResult
  try {
    result = (await execute(deps.binding, identity, connectOperation(env, { ...connect, connection_id: connectionId })))
      .value
  } catch (err) {
    try {
      await deps.credentials.deleteById(credentialId)
    } catch {
      console.error('[gmail] credential not removed after a failed connect')
    }
    // The unit's assertions answer one drift: ask whether the purge, or a connector's capture of the mailbox, is the reason.
    if (err instanceof UnitDriftError) {
      if ((await execute(deps.binding, identity, purgeUnfinishedOperation(connect.google_sub))).value)
        throw new PurgeInProgress()
      if ((await execute(deps.binding, identity, connectorCaptureOwnerOperation(connect.mailbox))).value)
        throw new CaptureOwned()
    }
    throw err
  }
  // 3. A reconnect's older rows. The connect has committed and stands: readers take the newest row, and the next rotation removes the rest.
  if (!result.created) {
    try {
      await deps.credentials.deleteOthers(connectionId, credentialId)
    } catch {
      console.error('[gmail] old credentials not removed after reconnect')
    }
  }
  return result
}
