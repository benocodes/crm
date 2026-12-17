// `connections.create` ([[CHN1069]] D12, 1066.23; D10's connect half, 1069.4-1069.7): a person connects an address to an installed connector. Core calls the connector's `connect`
// and parses its answer at runtime, then runs ONE unit as the person: the own `email` identity for the address, the connection (its connector and capabilities), the provider's
// row in `connection_providers` and `connection.created`. The unit's guards are commit-time assertions (`NOT EXISTS`, invariant 3), so a writer between the plan and the commit
// aborts it as drift and the second plan reads the winner and refuses with its code.
import { sql, type SqlBool } from 'kysely'
import { z } from 'zod'
import {
  Found,
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readMaybe,
  step,
  unit,
  type EventReceipt,
  type Step,
} from '@vibase/storage'
import { eventStatement } from '../outbox.js'
import { ensureOwnProgram } from '../identity/resolve.js'
import { normalizeIdentityValue } from '../identity/normalize.js'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'
import { connections, type ConnectionRecord } from '../resources/connections.js'
import { afterOf, receipt, resultStep, toRecord } from '../storage/crud.js'
import { CONNECTOR_CAPABILITIES } from '../vocabularies.js'
import { captureOwners, identityOfAddress, noCaptureOwner } from './capture-owner.js'
import { unfinishedPurge } from './connect.js'
import type { InstalledConnector } from './installed.js'

const body = z.strictObject({
  connector: z
    .string()
    .min(1)
    .max(64)
    .describe("The installed connector's id, as `schema.get` lists it under connectors."),
  address: z.string().min(1).describe("The address to connect: the connection's own identity."),
  capabilities: z
    .array(z.enum(CONNECTOR_CAPABILITIES))
    .min(1)
    .optional()
    .describe(
      'What the connection should do: a non-empty subset of what the connector offers. Default: everything it offers.',
    ),
})

/** The code a connector may refuse with (1069.4): lower snake case, 1 to 64 characters. */
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/
const MAX_ACCOUNT_ID = 200

const failed = (): ApiError =>
  new ApiError(502, 'connector_failed', 'the connector did not answer the connect with an account')

interface Connected {
  account_id: string
  capabilities: string[]
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Calls the connector's `connect` and parses its answer (1069.4, 1069.5): `{ account_id, display_name?, capabilities }` with a non-empty subset of what was asked, or
 * `{ refused: { code, message } }` (422 with that code). A throw, a credential and anything else are `502 connector_failed`, and nothing has been written.
 */
async function connectAnswer(
  installed: InstalledConnector,
  address: string,
  requested: readonly string[],
): Promise<Connected> {
  let raw: unknown
  try {
    raw = await (installed.connect as (input: unknown) => unknown)({ address, capabilities: [...requested] })
  } catch (err) {
    // The class only: a connector's message may carry a provider's text or a secret.
    console.error(`[connector] ${installed.id}: connect failed (${err instanceof Error ? err.name : 'error'})`)
    throw failed()
  }
  if (!isObject(raw)) throw failed()
  if (Object.hasOwn(raw, 'refused')) {
    const refused = raw.refused
    if (
      Object.keys(raw).length !== 1 ||
      !isObject(refused) ||
      typeof refused.code !== 'string' ||
      !REFUSAL_CODE.test(refused.code) ||
      typeof refused.message !== 'string' ||
      refused.message.length === 0
    )
      throw failed()
    throw new ApiError(422, refused.code, refused.message)
  }
  // 1069.5: until the first connector with a credential wires the credential store, a credential is refused before any write.
  if (Object.hasOwn(raw, 'credential')) throw failed()
  const { account_id, display_name, capabilities } = raw
  if (typeof account_id !== 'string' || account_id.length === 0 || account_id.length > MAX_ACCOUNT_ID) throw failed()
  if (display_name !== undefined && typeof display_name !== 'string') throw failed()
  if (
    !Array.isArray(capabilities) ||
    capabilities.length === 0 ||
    !capabilities.every((c) => typeof c === 'string' && requested.includes(c))
  )
    throw failed()
  return { account_id, capabilities: [...new Set(capabilities as string[])] }
}

const EXISTING = 'connect:existing'
const PURGE = 'connect:purge'
const OWNER = 'connect:owner'
const sub = (key: string): string => `connect:a:${key}`
const bare = (s: Step): Step => ({ query: s.query, ...(s.expect ? { expect: s.expect } : {}) })
const eventExists = (id: string) => sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${id})`

export function connectionCreateOperation(connectors: readonly InstalledConnector[]): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'meta',
    name: 'connections.create',
    summary: 'Connect an address to an installed connector',
    description:
      "Human only. Names an installed connector and an address; Vibase asks the connector to connect it and records the connection, its own address (an own email identity), what the connection can do (capabilities: capture, send, and so on; default everything the connector offers) and the connector. Answers 201 with the connection. 404 connector_not_installed; 422 capability_not_offered for a capability the connector does not offer, or with the connector's own code when it refuses the address; 409 already_connected for an account that is connected; 409 capture_owned when another live connection on the address already captures (connect again without capture, or disconnect it first); 409 purge_in_progress while a purge of the account has not finished; 502 connector_failed when the connector gave no valid answer. 403 user_required for an agent.",
    tags: ['connections'],
    method: 'post',
    path: '/connections',
    scope: { resource: 'connections', action: 'write' },
    proposal: { eligible: false, reason: "connecting an account is a person's act and is not proposable" },
    validation: 'adapter',
    d1Only: true,
    // A unit that drifted (the address became captured, the account was connected, an identity appeared) is planned afresh: the second plan reads the winner and refuses with its code.
    replanOnDrift: true,
    request: { body },
    response: { status: 201, schema: connections.record },
    prepare: async (env, input) => {
      // Refusal order: the scope and `d1Only` first (before `prepare`); then who (before the connector is called), the address, the connector, its capabilities, then its answer.
      if (env.actor.kind !== 'user')
        throw new ApiError(403, 'user_required', 'connecting an account needs a signed-in person')
      const asked = input.body as z.infer<typeof body>
      let address: string
      try {
        address = normalizeIdentityValue('email', asked.address)
      } catch {
        throw new ApiError(400, 'validation_error', 'address is not a valid email address')
      }
      const installed = connectors.find((c) => c.id === asked.connector)
      if (!installed)
        throw new ApiError(404, 'connector_not_installed', `no connector "${asked.connector}" is installed`)
      const requested = [...new Set(asked.capabilities ?? installed.capabilities)]
      const missing = requested.filter((c) => !installed.capabilities.includes(c))
      if (missing.length > 0)
        throw new ApiError(
          422,
          'capability_not_offered',
          `connector "${installed.id}" does not offer ${missing.join(', ')} (it offers ${installed.capabilities.join(', ')})`,
        )
      const answer = await connectAnswer(installed, address, requested)

      const actor = env.actor.id
      const at = codecs.timestamp.write(env.now)
      const provider = installed.provider.id
      const capture = answer.capabilities.includes('capture')
      const connectionId = env.newId()
      const eventId = env.newId()
      const ownProgram = ensureOwnProgram(env, { kind: 'email', value: address })
      return defineOperation<ConnectionRecord>({
        name: 'connections.create',
        mutates: true,
        reads: (qc) => ({
          [EXISTING]: readMaybe(
            qc.db
              .selectFrom('connections')
              .select('connections.id')
              .where('connections.provider', '=', provider)
              .where('connections.account_id', '=', answer.account_id)
              .where('connections.deleted_at', 'is', null),
          ),
          [PURGE]: readMaybe(unfinishedPurge(qc, answer.account_id, provider).limit(1)),
          ...(capture ? { [OWNER]: readMaybe(captureOwners(qc, address, 'any').limit(1)) } : {}),
          ...Object.fromEntries(Object.entries(ownProgram.reads(qc)).map(([k, v]) => [sub(k), v])),
        }),
        build: (found, qc) => {
          const existing = found.maybe(EXISTING)
          if (existing)
            throw new ApiError(
              409,
              'already_connected',
              `this account is already connected (connection ${String(existing.id)})`,
            )
          if (found.maybe(PURGE))
            throw new ApiError(
              409,
              'purge_in_progress',
              'a purge of this account is not finished; connect it again once it has',
            )
          const owner = capture ? found.maybe(OWNER) : null
          if (owner) {
            const by =
              owner.connector === null
                ? 'a google connection'
                : `a ${String(owner.provider)} connection (connector ${String(owner.connector)})`
            throw new ApiError(
              409,
              'capture_owned',
              `${address} is already captured by ${by} (${String(owner.id)}); connect again without capture, or disconnect it first`,
            )
          }
          const events: EventReceipt[] = []
          const steps: Step[] = [
            // Asserted at commit: a purge queued, or the account connected, since the plan aborts the whole unit as drift.
            assertStep(qc, sql<SqlBool>`not exists ${unfinishedPurge(qc, answer.account_id, provider)}`),
          ]
          // 1. The own identity: the program's statements and its event; its result select is not ours.
          const built = ownProgram.build(
            Found.ofRows(Object.fromEntries(Object.keys(ownProgram.reads(qc)).map((k) => [k, found.all(sub(k))]))),
            qc,
          )
          steps.push(...built.steps.filter((s) => s.label !== 'result').map(bare))
          for (const e of built.events) {
            events.push(e)
            // A stale plan (the identity changed since the read) skips its event: abort as drift rather than connect without it.
            steps.push(assertStep(qc, eventExists(e.id)))
          }
          steps.push(
            assertStep(
              qc,
              sql<SqlBool>`not exists (select 1 from "connections" where "connections"."provider" = ${provider} and "connections"."account_id" = ${answer.account_id} and "connections"."deleted_at" is null)`,
            ),
          )
          if (capture) steps.push(assertStep(qc, noCaptureOwner(qc, address, 'any')))
          // 2. The provider's row (the one runtime writer of a reference table, D11) and the connection; neither provider row nor identity emits an event of its own.
          steps.push(
            bare(
              step(
                qc.db
                  .insertInto('connection_providers')
                  .values({ provider })
                  .onConflict((oc) => oc.column('provider').doNothing()),
              ),
            ),
            step(
              qc.db.insertInto('connections').values({
                id: connectionId,
                created_at: at,
                updated_at: at,
                created_by: actor,
                provider,
                connector: installed.id,
                capabilities: answer.capabilities,
                account_id: answer.account_id,
                identity_id: identityOfAddress(address) as never,
                owner_id: actor,
                status: 'active',
                granted_scopes: [],
                connected_at: at,
                exclude_group_addresses: true,
                exclude_personal_domains: true,
                contact_creation: 'sent',
              }),
              'first-mutation',
            ),
            step(
              eventStatement(qc, {
                id: eventId,
                at,
                actorId: actor,
                type: 'connection.created',
                resourceType: 'connection',
                resourceId: connectionId,
                before: null,
                after: afterOf(connections),
              }),
              'first-event',
            ),
            resultStep(connections, qc, env, connectionId, eventId),
          )
          events.push(receipt(connections, eventId, 'created', connectionId))
          return unit({
            steps,
            events,
            decode: (rows) => {
              if (rows.length === 0) throw new UnitDriftError('connections.create')
              return toRecord(connections, rows[0]!)
            },
          })
        },
      })
    },
  }
}
