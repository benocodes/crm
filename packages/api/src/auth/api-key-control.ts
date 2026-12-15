import {
  codecs,
  defineOperation,
  execute,
  readMaybe,
  unit,
  type PreparedOperation,
  type StorageBinding,
} from '@vibase/storage'
import type { ApiKeyStorePort } from '../admin/api-key-port.js'
import { ScopeSet } from '../scopes.js'
import { DEPLOY_AGENT_SCOPES, DEPLOY_RESERVED } from './deploy-agent.js'
import type { InternalEnv } from '../storage/internal.js'
import { hashApiKey, LAST_USED_THROTTLE_MS } from './api-keys.js'
import type { Principal } from './types.js'

// API-key authentication against the control plane's `api_keys` ONLY ([[CORE350]], [[CORE259]] D5, D11, D17; [[CORE329]] P2). The port is the only way this package reaches keys: the Worker composition builds it over
// the control store and hands it in, as the audit and webhook ports. A hash control does not hold is `null`, with no CRM read; without a port (the parked Postgres composition, which has no control store, D15/D17) every key is `null`.

export interface ApiKeyState {
  lastUsedAt: string | null
  revokedAt: string | null
  expiresAt: string | null
}
/** The immutable mapping of a key (id, agent) and its mutable fields as read. */
export interface ApiKeyLookup extends ApiKeyState {
  id: string
  agentId: string
}
export interface ApiKeyControlPort {
  /** The key behind a hash; `null` when control has none. */
  findByHash(keyHash: string): Promise<ApiKeyLookup | null>
  /** The mutable fields of a key by id; `null` when the row is gone. */
  readState(id: string): Promise<ApiKeyState | null>
  /** Stamps `last_used_at` (no audit row, nothing else); `true` when it wrote. */
  stampUsed(a: { id: string; now: string }): Promise<boolean>
}
export interface ApiKeyControlRuntime {
  port: ApiKeyControlPort
  /** [[CORE351]] P5: the store of the four `api_keys.*` operations; absent: they answer `501 provider_not_configured`. Composition sets both from one control store. */
  store?: ApiKeyStorePort | null
}
export type ApiKeyAuthenticator = (storage: StorageBinding, key: string, env: InternalEnv) => Promise<Principal | null>

/** Most key mappings one isolate remembers; the least recently used goes first. A mapping is a few strings, so 1000 is about 150 KB at most. */
export const API_KEY_CACHE_MAX_ENTRIES = 1000

const AGENT = 'auth:agent'
interface AgentRow {
  scopes: string[]
  disabled: boolean
  /** [[CORE573]] D14: `delegated_by` is set; a delegated agent is never reachable by key. */
  delegated: boolean
  /** [[AGT1043]] D3: `'deploy'` for the reserved deploy agent: its authority is the code constant, whatever `scopes` stores. */
  reserved: boolean
}

/** One read-only internal unit: the agent a control key names, by id (keys in control have no foreign key to the CRM's agents, [[CORE259]] D8). */
export function apiKeyAgentOperation(agentId: string): PreparedOperation<AgentRow | null> {
  return defineOperation<AgentRow | null>({
    name: 'auth.api_key_agent',
    mutates: false,
    reads: (qc) => ({
      [AGENT]: readMaybe(
        qc.db
          .selectFrom('agents')
          .select(['agents.scopes', 'agents.disabled_at', 'agents.delegated_by', 'agents.reserved'])
          .where('agents.id', '=', agentId),
      ),
    }),
    build: (found) => {
      const row = found.maybe(AGENT)
      const agent: AgentRow | null = row
        ? {
            scopes: codecs.stringArray.read(row.scopes),
            disabled: codecs.timestamp.readNullable(row.disabled_at) !== null,
            delegated: row.delegated_by != null,
            reserved: row.reserved === DEPLOY_RESERVED,
          }
        : null
      return unit({ steps: [], events: [], decode: () => agent })
    },
  })
}

/**
 * The authenticator of one composed app ([[CORE350]] P1 to P4). The cache is per authenticator (one per isolate in production): key hash to the immutable `(key id, agent id, organisation id)` only. Revocation, expiry,
 * `last_used_at`, the agent's `disabled_at` and scopes are read on every request; a miss is never cached.
 */
export function createApiKeyAuthenticator(opts: {
  port: ApiKeyControlPort | null
  maxEntries?: number
}): ApiKeyAuthenticator {
  const { port } = opts
  if (!port) return async () => null
  const max = opts.maxEntries ?? API_KEY_CACHE_MAX_ENTRIES
  const cache = new Map<string, { id: string; agentId: string }>()
  const remember = (hash: string, m: { id: string; agentId: string }) => {
    cache.delete(hash)
    cache.set(hash, m)
    while (cache.size > max) cache.delete(cache.keys().next().value as string)
  }

  const readAgent = async (storage: StorageBinding, agentId: string) =>
    (await execute(storage, { kind: 'internal', organizationId: null }, apiKeyAgentOperation(agentId))).value

  /** P1 (a): the rules over a control key's state and its agent. A valid key last used a minute ago or never is stamped in control. */
  async function judge(
    storage: StorageBinding,
    m: { id: string; agentId: string },
    state: ApiKeyState,
    agent: AgentRow | null,
    now: Date,
  ): Promise<Principal | null> {
    if (state.revokedAt !== null) return null
    if (state.expiresAt !== null && Date.parse(state.expiresAt) <= now.getTime()) return null
    // [[CORE573]] D14: a delegated agent's key (issued before D13, or seeded) fails as a revoked one does; the key row is untouched.
    if (!agent || agent.disabled || agent.delegated) return null
    // [[CORE803]] 803.2: a key row carries no organisation; the control pairing check (control marker = CRM marker, composition's) is the one guard, so the principal's organisation is the binding's. Only a D1 binding has one (the parked Postgres composition has no control store).
    if (storage.kind !== 'd1') return null
    const cutoff = now.getTime() - LAST_USED_THROTTLE_MS
    if (state.lastUsedAt === null || Date.parse(state.lastUsedAt) < cutoff)
      await port!.stampUsed({ id: m.id, now: now.toISOString() })
    return {
      actor: agent.reserved
        ? { id: m.agentId, kind: 'agent', reserved: DEPLOY_RESERVED }
        : { id: m.agentId, kind: 'agent' },
      organizationId: storage.organizationId,
      // [[AGT1043]] D3: the deploy agent holds exactly the constant; no other agent's list can hold `agents:*` (`isAgentGrantable`).
      scopes: ScopeSet.parse(agent.reserved ? DEPLOY_AGENT_SCOPES : agent.scopes),
    }
  }

  return async (storage, key, env) => {
    const hash = await hashApiKey(key)
    const cached = cache.get(hash)
    if (cached) {
      // P3: no hash lookup; the state and the agent are read together. A vanished state row evicts the entry and the cold path answers (control only: a deleted key is `null`).
      const [state, agent] = await Promise.all([port.readState(cached.id), readAgent(storage, cached.agentId)])
      if (state) {
        remember(hash, cached)
        return judge(storage, cached, state, agent, env.now)
      }
      cache.delete(hash)
    }
    const found = await port.findByHash(hash)
    if (!found) return null
    const m = { id: found.id, agentId: found.agentId }
    remember(hash, m)
    return judge(storage, m, found, await readAgent(storage, m.agentId), env.now)
  }
}
