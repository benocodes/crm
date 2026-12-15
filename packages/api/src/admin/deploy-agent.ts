import { sql, type Kysely, type SqlBool } from 'kysely'
import {
  bind,
  codecs,
  defineOperation,
  execute,
  step,
  unit,
  uuidv7,
  type PreparedOperation,
  type QueryContext,
  type Read,
  type StorageBinding,
} from '@vibase/storage'
import { DEPLOY_AGENT_NAME, DEPLOY_AGENT_SCOPES, DEPLOY_RESERVED } from '../auth/deploy-agent.js'
import { SYSTEM_PRINCIPAL_READ, systemPrincipalRead, systemPrincipalSteps } from '../directory/system-principal.js'
import { eventStatement } from '../outbox.js'
import { agents } from '../resources/agents.js'
import { columnsOf } from '../storage/crud.js'
import { assertStep } from '@vibase/storage'

// [[AGT1043]] D5: the unit that creates the reserved deploy agent: its principal, the agent (`reserved = 'deploy'`, the four scopes, created by the system principal) and its `agent.created` event, in one unit. Nothing calls it yet: the deploy
// tooling runs it over the instance's bindings before it mints a key (cycle 2, #1045).

const loose = (qc: QueryContext) => qc.db as unknown as Kysely<Record<string, Record<string, unknown>>>

/**
 * ONE internal unit, idempotent whatever the plan saw: every write is guarded in SQL by the absence of a reserved agent, so a second run (or a racing one) writes nothing, not even an orphan principal. The agent's insert also carries
 * `ON CONFLICT DO NOTHING` on the unique index (never a caught constraint failure, invariant 3), `agent.created` is gated on that insert having applied, and an assertion closes the unit: the reserved agent exists. The ids are drawn in
 * order: agent, event, system principal (used only when none exists).
 */
export function ensureDeployAgentOperation(a: {
  agentId: string
  eventId: string
  systemId: string
  now: Date
}): PreparedOperation<string> {
  const at = codecs.timestamp.write(a.now)
  return defineOperation<string>({
    name: 'ops.ensure_deploy_agent',
    mutates: true,
    reads: (qc) => ({ [SYSTEM_PRINCIPAL_READ]: systemPrincipalRead(qc) as Read }),
    build: (found, qc) => {
      const sys = systemPrincipalSteps(qc, found.maybe(SYSTEM_PRINCIPAL_READ), a.systemId, at)
      const absent = sql<SqlBool>`not exists (select 1 from "agents" where "agents"."reserved" = ${DEPLOY_RESERVED})`
      const principal = loose(qc)
        .insertInto('principals')
        .columns(['id', 'kind', 'created_at'])
        .expression(
          loose(qc)
            .selectNoFrom([
              bind(qc, 'uuid', a.agentId).as('id'),
              bind(qc, 'text', 'agent').as('kind'),
              bind(qc, 'timestamp', at).as('created_at'),
            ])
            .where(absent),
        )
      // The principal row of this id exists only if the guard above held: the agent is inserted exactly then.
      const inserted = sql<SqlBool>`exists (select 1 from "principals" where "principals"."id" = ${a.agentId})`
      const agent = loose(qc)
        .insertInto('agents')
        .columns(['id', 'created_at', 'updated_at', 'name', 'scopes', 'created_by', 'reserved'])
        .expression(
          loose(qc)
            .selectNoFrom([
              bind(qc, 'uuid', a.agentId).as('id'),
              bind(qc, 'timestamp', at).as('created_at'),
              bind(qc, 'timestamp', at).as('updated_at'),
              bind(qc, 'text', DEPLOY_AGENT_NAME).as('name'),
              bind(qc, 'string_array', [...DEPLOY_AGENT_SCOPES]).as('scopes'),
              bind(qc, 'uuid', sys.id).as('created_by'),
              bind(qc, 'text', DEPLOY_RESERVED).as('reserved'),
            ])
            .where(inserted),
        )
        .onConflict((oc) => oc.doNothing())
      const reservedExists = sql<SqlBool>`exists (select 1 from "agents" where "agents"."reserved" = ${DEPLOY_RESERVED})`
      const steps = [
        ...sys.steps,
        step(principal),
        step(agent),
        step(
          eventStatement(qc, {
            id: a.eventId,
            at,
            actorId: sys.id,
            type: 'agent.created',
            resourceType: 'agent',
            resourceId: a.agentId,
            before: null,
            after: { table: 'agents', columns: columnsOf(agents) },
          }),
          'first-event',
        ),
        assertStep(qc, reservedExists),
        step(qc.db.selectFrom('agents').select('agents.id').where('agents.reserved', '=', DEPLOY_RESERVED), 'result'),
      ]
      return unit({
        steps: steps.map((s, i) => (i === 0 && !s.label ? { ...s, label: 'first-mutation' as const } : s)),
        events: [{ id: a.eventId, type: 'agent.created', resourceType: 'agent', resourceId: a.agentId }],
        decode: (rows) => String(rows[0]!.id),
      })
    },
  })
}

/**
 * Creates the deploy agent when the instance has none and returns its id (the existing one's, when it has). `storage` is the instance's binding; the ids and clock are injectable for tests.
 */
export async function ensureDeployAgent(
  storage: StorageBinding,
  env: { now?: Date; newId?: () => string } = {},
): Promise<string> {
  if (storage.kind !== 'd1') throw new Error('the deploy agent is created on a D1 deployment only')
  const now = env.now ?? new Date()
  const newId = env.newId ?? (() => uuidv7(now))
  const agentId = newId()
  const eventId = newId()
  const systemId = newId()
  return (
    await execute(
      storage,
      { kind: 'internal', organizationId: null },
      ensureDeployAgentOperation({ agentId, eventId, systemId, now }),
    )
  ).value
}
