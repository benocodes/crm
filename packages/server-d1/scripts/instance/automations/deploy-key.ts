// The deploy agent and its per-run key over the instance's own databases ([[AGT1043]] D5 to D7, [[AGT1045]]): the same remote platform proxy `setup`'s bootstrap step opens, the agent made by `ensureDeployAgent`, the key written
// through the control store's `insertApiKey` (its `api_key.created` audit row as usual) and revoked through `revokeApiKey`. Every method opens the proxy and disposes it on every path.
import { ensureDeployAgent, generateApiKey } from '@vibase/api'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, insertApiKey, openControlDb, pruneApiKeys, revokeApiKey, type D1Like } from '@vibase/storage-d1'
import { readDeployment } from '../../../src/init-deployment.js'
import { withGeneratedConfigAsync } from '../config.js'
import { InstanceRefusal, type InstanceDeps, type InstanceSettings } from '../types.js'
import type { DeployKeys, MintedKey } from './ports.js'

/** D6: a key lives 30 minutes; a killed run's key expires by itself. */
export const KEY_LIFETIME_MS = 30 * 60_000
/** D7: rows revoked or expired longer ago than this are pruned. */
export const PRUNE_AFTER_MS = 90 * 24 * 60 * 60_000

/**
 * D6: what made the key, written as `ref` in the audit detail. A build names its commit in full (`deploy <sha>`, [[OPS1044]]); a run from a person's folder names it short (`cli <short sha>`), and `cli` alone outside a
 * repository or with no commit.
 */
export function deployRef(o: { build: boolean; sha: string | null }): string {
  if (o.build) return o.sha === null ? 'deploy' : `deploy ${o.sha}`
  return o.sha === null ? 'cli' : `cli ${o.sha.slice(0, 7)}`
}

const SYSTEM_SQL = "select id from principals where kind = 'system' limit 1"

export function deployKeys(
  deps: InstanceDeps,
  o: { settings: InstanceSettings; env: Record<string, string> },
): DeployKeys {
  /** The proxy is open for `fn` only, and disposed on every path. */
  const withDatabases = <T>(fn: (crm: D1Like, control: D1Like) => Promise<T>): Promise<T> =>
    withGeneratedConfigAsync(
      { packageDir: deps.packageDir, settings: o.settings, tmpRoot: deps.tmpRoot },
      async (configPath) => {
        const { d1, control, dispose } = await deps.openD1({
          configPath,
          remoteBindings: true,
          persist: false,
          env: o.env,
        })
        try {
          if (!control) throw new InstanceRefusal('the control database is not bound in the instance proxy')
          return await fn(d1, control)
        } finally {
          await dispose()
        }
      },
    )
  const systemOf = async (crm: D1Like): Promise<string> => {
    const row = await crm.prepare(SYSTEM_SQL).first()
    if (!row) throw new InstanceRefusal('the CRM database has no system principal: the instance is not initialised')
    return row.id as string
  }
  return {
    hasReserved: () =>
      withDatabases(async (crm) => {
        const row = await crm
          .prepare("select 1 as present from pragma_table_info('agents') where name = 'reserved'")
          .first()
        return row !== null && row !== undefined
      }),
    mint: (ref) =>
      withDatabases(async (crm, control): Promise<MintedKey> => {
        const link = await readDeployment(crm)
        if (!link)
          throw new InstanceRefusal('the CRM database has no deployment marker: the instance is not initialised')
        const now = new Date(deps.now())
        // D5: the reserved agent exists (the creation unit is idempotent), then D7's prune, then the key.
        const agentId = await ensureDeployAgent(d1Binding(crm, link), { now })
        const actorId = await systemOf(crm)
        const store = openControlDb(control)
        await pruneApiKeys(store, { agentId, before: new Date(now.getTime() - PRUNE_AFTER_MS).toISOString() })
        const secret = await generateApiKey((n) => crypto.getRandomValues(new Uint8Array(n)))
        const id = uuidv7(now)
        const expiresAt = new Date(now.getTime() + KEY_LIFETIME_MS).toISOString()
        const outcome = await insertApiKey(store, {
          id,
          auditId: uuidv7(now),
          actorId,
          agentId,
          keyHash: secret.hash,
          prefix: secret.prefix,
          expiresAt,
          now: now.toISOString(),
          ref,
        })
        if (outcome !== 'created') throw new Error('the deploy key could not be written to the control database')
        return { id, key: secret.key, prefix: secret.prefix, agentId, actorId, expiresAt }
      }),
    revoke: (key) =>
      withDatabases(async (_crm, control) => {
        // A use of the key stamps its row between the read and the guarded update (`drifted`): read again.
        for (let attempt = 0; attempt < 3; attempt++) {
          const outcome = await revokeApiKey(openControlDb(control), {
            id: key.id,
            auditId: uuidv7(),
            actorId: key.actorId,
            now: new Date(deps.now()).toISOString(),
          })
          if (outcome !== 'drifted') return
        }
        throw new Error('the deploy key could not be revoked: its row kept changing')
      }),
  }
}
