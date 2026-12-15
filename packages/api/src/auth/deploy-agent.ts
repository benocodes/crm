import { sql, type SqlBool } from 'kysely'
import { defineOperation, readAll, unit, type PreparedOperation } from '@vibase/storage'
import type { Actor } from './types.js'

// [[AGT1043]]: the reserved deploy agent's authority and reach, in one place. Its scopes are a constant (D3), whatever its stored list says; its reach (D4) is the automation agents (a non-null `automation_name`),
// their keys and their subscriptions, and, for the agent operations only, itself. Every operation that narrows for it asks the predicates below.

/** The `agents.reserved` value of the deploy agent (D1). */
export const DEPLOY_RESERVED = 'deploy' as const
/** The deploy agent's name (D1): a label only; it is found by `reserved`, never by this. */
export const DEPLOY_AGENT_NAME = 'vibase-deploy'
/** D3: exactly what the deploy agent's principal holds, from this constant and never from its stored `scopes`. The one exception to `agents:*` being human-only. */
export const DEPLOY_AGENT_SCOPES: readonly string[] = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']

/** Whether the caller is the reserved deploy agent: set by the API-key authenticator from the agent's row, on the principal's actor. */
export const isDeployCaller = (actor: Actor): boolean => actor.reserved === DEPLOY_RESERVED

/** D4, the agent operations: an automation agent, or the deploy agent itself. Decided on the stored row. */
export const deployReachesAgent = (actor: Actor, row: { id: string; automation_name: string | null }): boolean =>
  row.automation_name !== null || row.id === actor.id

/** D4, keys and subscriptions: only an automation agent's (the deploy agent's own are outside its reach). */
export const deployReachesOwned = (automationAgentIds: ReadonlySet<string>, agentId: string): boolean =>
  automationAgentIds.has(agentId)

/** The SQL form of `deployReachesAgent`, the one restriction of the generic `agents.list`. */
export const deployAgentListRestriction = (actor: Actor) => () =>
  sql<SqlBool>`(${sql.ref('agents.automation_name')} is not null or ${sql.ref('agents.id')} = ${actor.id})`

/** A read-only program: the ids of every automation agent (a non-null `automation_name`), for the control operations (keys, subscriptions) that judge reach on rows that live in the control plane. */
export function automationAgentIdsOperation(): PreparedOperation<string[]> {
  return defineOperation<string[]>({
    name: 'agents.automation_ids',
    mutates: false,
    reads: (qc) => ({
      ids: readAll(
        qc.db
          .selectFrom('agents')
          .select('agents.id')
          .where('agents.automation_name', 'is not', null)
          .orderBy('agents.id'),
      ),
    }),
    build: (found) => unit({ steps: [], events: [], decode: () => found.all('ids').map((r) => String(r.id)) }),
  })
}
