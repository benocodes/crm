// `messages.inject` ([[CHN1071]] D19): an agent or a person hands a connector's connection a message as if its provider had delivered it. Core checks the connection and resolves the reply, then calls the connector's `inject`,
// which builds a provider-shaped message and captures it through `host.capture` as a real provider's webhook would. Only a connector that exists to fabricate mail declares `inject` (the sandbox); a connector to a real provider must not.
import { sql } from 'kysely'
import { z } from 'zod'
import { defineOperation, readMaybe, unit, type Row } from '@vibase/storage'
import type { ConnectorHostApi } from '../connectors/host.js'
import type { InstalledConnector } from '../connections/installed.js'
import { ApiError } from '../errors.js'
import type { TenantOperation } from '../registry.js'

const address = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine((s) => /^[\x21-\x7e]+$/.test(s), 'ASCII mailbox required')

const body = z.strictObject({
  connection_id: z
    .uuid()
    .describe(
      'A live, active connection of an installed connector that can capture and declares inject (schema.get lists such a connector as injectable).',
    ),
  from: z.strictObject({
    address,
    name: z.string().min(1).max(200).optional().describe("The sender's display name."),
  }),
  to: z.array(address).min(1).max(50),
  cc: z.array(address).max(50).optional(),
  subject: z.string().min(1).max(998),
  text: z.string().max(65536).describe('Plain text, at most 65536 characters.'),
  in_reply_to_message_id: z
    .uuid()
    .optional()
    .describe(
      'A message of this connection this one answers (a Vibase message id): the new message is threaded with it, as a reply in the provider would be.',
    ),
  occurred_at: z.iso.datetime({ offset: true }).optional().describe('When the message arrived. Default: now.'),
})
type Body = z.infer<typeof body>

const response = z.object({
  message_id: z.uuid().describe('The captured message.'),
  thread_id: z.uuid().describe("Its thread: the replied-to message's when in_reply_to_message_id was given."),
})

const unsupported = (why: string): ApiError =>
  new ApiError(409, 'inject_unsupported', `this connection cannot take an injected message: ${why}`)

interface Loaded {
  connection: Row | null
  parent: Row | null
}

export function messageInjectOperation(
  connectors: readonly InstalledConnector[],
  hostFor: ((connector: InstalledConnector) => ConnectorHostApi) | undefined,
): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'api',
    name: 'messages.inject',
    summary: "Inject an inbound message into a connector's connection (the sandbox)",
    description:
      "Hands the connection's connector a message as if its provider had delivered it; the connector builds it and Vibase captures it as it captures any mail, attributed to the connection's owner. Only a connector that fabricates mail declares inject (the sandbox; schema.get lists connectors with injectable: true). Answers 201 with message_id and thread_id. 404 not_found for an unknown connection; 409 inject_unsupported for a deleted connection, one that needs a reconnect, a Google connection, a connector that is not installed or cannot inject, or a connection without capture; 409 no_sendable_connection for an in_reply_to_message_id that is not a message of this connection; 409 inject_not_captured when a capture setting of the connection excluded the message; 502 connector_failed when the connector threw.",
    tags: ['messages'],
    method: 'post',
    path: '/messages/inject',
    scope: { resource: 'messages', action: 'write' },
    proposal: { eligible: false, reason: 'injecting a message fabricates history and is not proposable' },
    validation: 'adapter',
    d1Only: true,
    request: { body },
    response: { status: 201, schema: response },
    prepare: async (env, input, ctx) => {
      const asked = input.body as Body
      const loaded = await ctx!.read(
        defineOperation<Loaded>({
          name: 'messages.inject.plan',
          mutates: false,
          reads: (qc) => ({
            connection: readMaybe(
              sql<Row>`select c.id, c.provider, c.connector, c.capabilities, c.status, c.deleted_at from connections c where c.id = ${asked.connection_id}`.compile(
                qc.db,
              ),
            ),
            ...(asked.in_reply_to_message_id
              ? {
                  parent: readMaybe(
                    sql<Row>`select m.id, m.external_id, m.in_reply_to from messages m
                      where m.id = ${asked.in_reply_to_message_id} and m.kind = 'message' and m.retracted_at is null
                        and exists (select 1 from message_sources s where s.message_id = m.id and s.connection_id = ${asked.connection_id})`.compile(
                      qc.db,
                    ),
                  ),
                }
              : {}),
          }),
          build: (found) =>
            unit({
              steps: [],
              events: [],
              decode: () => ({ connection: found.maybe('connection'), parent: found.maybe('parent') }),
            }),
        }),
      )
      const c = loaded.connection
      if (!c) throw new ApiError(404, 'not_found', 'connection not found')
      if (c.deleted_at !== null) throw unsupported('it is disconnected')
      if (c.connector === null) throw unsupported('it is not a connector connection')
      if (c.status !== 'active') throw unsupported(`it is ${String(c.status)}`)
      const connector = connectors.find((i) => i.id === c.connector)
      if (!connector) throw unsupported(`connector "${String(c.connector)}" is not installed`)
      if (typeof connector.inject !== 'function')
        throw unsupported(`connector "${connector.id}" does not take injected messages`)
      const capabilities =
        typeof c.capabilities === 'string'
          ? (JSON.parse(c.capabilities) as string[])
          : (c.capabilities as string[] | null)
      if (!capabilities?.includes('capture')) throw unsupported('it does not hold capture')
      if (!hostFor) throw unsupported('this deployment runs no connector')
      if (asked.in_reply_to_message_id && !loaded.parent)
        throw new ApiError(409, 'no_sendable_connection', 'the message to reply to is not a message of this connection')
      const parent = loaded.parent
      const host = hostFor(connector)
      // The messages the connector hands the host, to find what it captured: the connector's `inject` answers nothing.
      const handed: string[] = []
      const watching: ConnectorHostApi = {
        ...host,
        capture: (connectionId, messages) => {
          for (const m of messages) handed.push(String((m as { provider_message_id?: unknown }).provider_message_id))
          return host.capture(connectionId, messages)
        },
      }
      try {
        await (connector.inject as (i: unknown, h: unknown) => unknown)(
          {
            connection_id: asked.connection_id,
            from: asked.from,
            to: asked.to,
            ...(asked.cc ? { cc: asked.cc } : {}),
            subject: asked.subject,
            text: asked.text,
            occurred_at: new Date(asked.occurred_at ?? env.now).toISOString(),
            ...(parent
              ? {
                  in_reply_to: {
                    external_id: String(parent.external_id),
                    thread_hints: [
                      String(parent.external_id),
                      ...(parent.in_reply_to ? [String(parent.in_reply_to)] : []),
                    ],
                  },
                }
              : {}),
          },
          watching,
        )
      } catch (err) {
        console.error(`[connector] ${connector.id}: inject failed (${err instanceof Error ? err.name : 'error'})`)
        throw new ApiError(502, 'connector_failed', 'the connector did not capture the message')
      }
      const landed = handed.length
        ? await ctx!.read(
            defineOperation<Row | null>({
              name: 'messages.inject.landed',
              mutates: false,
              reads: (qc) => ({
                row: readMaybe(
                  sql<Row>`select m.id as message_id, m.thread_id as thread_id from message_sources s join messages m on m.id = s.message_id
                    where s.connection_id = ${asked.connection_id} and s.provider_message_id = ${handed[handed.length - 1]!}`.compile(
                    qc.db,
                  ),
                ),
              }),
              build: (found) => unit({ steps: [], events: [], decode: () => found.maybe('row') }),
            }),
          )
        : null
      if (!landed)
        throw new ApiError(409, 'inject_not_captured', "the connection's capture settings excluded the message")
      const value = { message_id: String(landed.message_id), thread_id: String(landed.thread_id) }
      return defineOperation({
        name: 'messages.inject',
        mutates: false,
        reads: () => ({}),
        build: () => unit({ steps: [], events: [], decode: () => value }),
      })
    },
  }
}
