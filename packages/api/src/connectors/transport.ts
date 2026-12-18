// The routing transport's connector half ([[CHN1071]] D21, D10's send half): `messages.send` on a connector's connection reaches that connector's `send` through the host, and an uncertain outcome its `reconcile`.
// The authorised content comes from the execution (arguments and the resolution pinned at authorisation, invariant 9); nothing is read again except that the connection is still the one that was authorised.
import { defineOperation, execute, readMaybe, unit, type Row, type StorageBinding } from '@vibase/storage'
import { sql } from 'kysely'
import type { InstalledConnector } from '../connections/installed.js'
import type { DispatchOutcome, ReconcileOutcome, Transport, TransportCall } from '../executions/transport.js'
import { PERMANENT_CODES } from '../executions/transport.js'
import { readSendBody } from '../messaging/send-body.js'
import type { ObjectStore } from '../objects/store.js'
import type { ConnectorHostApi } from './host.js'

export interface ConnectorTransportDeps {
  binding: StorageBinding
  organizationId: string
  connectors: readonly InstalledConnector[]
  /** The host bound to one connector, built per call. */
  hostFor: (connector: InstalledConnector) => ConnectorHostApi
  objects: ObjectStore
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The class only: a connector's message may carry a provider's text, an address or a secret. */
const failed = (connector: string, what: string, err: unknown): void =>
  console.error(`[connector] ${connector}: ${what} failed (${err instanceof Error ? err.name : 'error'})`)

/** A connector's answer to `send`, parsed as the rail's `DispatchOutcome`; anything else is `unknown`, because the send may have happened. */
function parseDispatch(raw: unknown): DispatchOutcome {
  if (isObject(raw)) {
    if (raw.kind === 'sent' && isObject(raw.result)) return { kind: 'sent', result: raw.result }
    if (raw.kind === 'unknown') return { kind: 'unknown' }
    if (raw.kind === 'not_sent') {
      if (raw.code === 'retryable')
        return {
          kind: 'not_sent',
          code: 'retryable',
          ...(typeof raw.retryAfterMs === 'number' && raw.retryAfterMs >= 0 ? { retryAfterMs: raw.retryAfterMs } : {}),
        }
      if ((PERMANENT_CODES as readonly unknown[]).includes(raw.code))
        return { kind: 'not_sent', code: raw.code as (typeof PERMANENT_CODES)[number] }
    }
  }
  return { kind: 'unknown' }
}

function parseReconcile(raw: unknown): ReconcileOutcome {
  if (isObject(raw)) {
    if (raw.kind === 'found' && isObject(raw.result)) return { kind: 'found', result: raw.result }
    if (raw.kind === 'not_found') return { kind: 'not_found' }
  }
  return { kind: 'unknown' }
}

export function connectorTransport(d: ConnectorTransportDeps): Transport {
  const connectorOf = (call: TransportCall): InstalledConnector | undefined =>
    d.connectors.find((c) => c.id === call.resolution.connector)

  /** The connection as authorised: still live, active, holding `send`, of this connector and at the same address. */
  async function live(call: TransportCall): Promise<boolean> {
    call.signal.throwIfAborted()
    const id = String(call.resolution.connection_id)
    const op = defineOperation<Row | null>({
      name: 'connectors.send_connection',
      mutates: false,
      reads: (qc) => ({
        c: readMaybe(
          sql<Row>`select i.value as mailbox from connections c join identities i on i.id = c.identity_id
            where c.id = ${id} and c.connector = ${String(call.resolution.connector)} and c.status = 'active' and c.deleted_at is null
              and exists (select 1 from json_each(c.capabilities) where value = 'send')`.compile(qc.db),
        ),
      }),
      build: (found) => unit({ steps: [], events: [], decode: () => found.maybe('c') }),
    })
    const row = (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
    return row !== null && row.mailbox === call.resolution.mailbox
  }

  /** The thread's subject for a reply (the connector has no mail to read it from): `Re: ` once. */
  async function replySubject(threadId: string): Promise<string> {
    const op = defineOperation<string | null>({
      name: 'connectors.send_thread_subject',
      mutates: false,
      reads: (qc) => ({ t: readMaybe(sql<Row>`select subject from threads where id = ${threadId}`.compile(qc.db)) }),
      build: (found) =>
        unit({ steps: [], events: [], decode: () => (found.maybe('t')?.subject as string | null | undefined) ?? null }),
    })
    const subject = (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
    const clean = (subject ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim()
    return /^re:/i.test(clean) ? clean : `Re: ${clean}`.trim()
  }

  async function inputOf(call: TransportCall) {
    const text = await readSendBody(d.objects, d.organizationId, call.arguments.body)
    const a = call.resolution.anchor as Record<string, unknown> | undefined
    const reply = a !== undefined
    const post = {
      from: String(call.resolution.mailbox),
      to: (call.arguments.to ?? []) as string[],
      cc: (call.arguments.cc ?? []) as string[],
      bcc: (call.arguments.bcc ?? []) as string[],
      subject: reply ? await replySubject(String(call.arguments.thread_id)) : String(call.arguments.subject ?? ''),
      text,
      client_ref: call.clientRef,
      provider_thread_id: a ? String(a.provider_thread_id) : null,
      provider_anchor_id: a ? String(a.provider_message_id) : null,
      ...(a
        ? {
            anchor_external_id: String(a.external_id),
            in_reply_to: String(a.external_id),
            references: [String(a.external_id)],
          }
        : {}),
    }
    return { connection_id: String(call.resolution.connection_id), post, client_ref: call.clientRef }
  }

  return {
    async dispatch(call) {
      const connector = connectorOf(call)
      // Uninstalled since the authorisation: the send was never made, and will not be (D21).
      if (!connector || typeof connector.send !== 'function') return { kind: 'not_sent', code: 'provider_rejected' }
      try {
        if (!(await live(call))) return { kind: 'not_sent', code: 'permission_missing' }
        let input
        try {
          input = await inputOf(call)
        } catch {
          return { kind: 'not_sent', code: 'provider_rejected' }
        }
        call.signal.throwIfAborted()
        return parseDispatch(await (connector.send as (i: unknown, h: unknown) => unknown)(input, d.hostFor(connector)))
      } catch (err) {
        // D10: a `send` that throws has told us nothing; the attempt is retried, and the connector's name (never its message) is logged.
        failed(connector.id, 'send', err)
        return { kind: 'not_sent', code: 'retryable' }
      }
    },
    async reconcile(call) {
      const connector = connectorOf(call)
      if (!connector || typeof connector.reconcile !== 'function') return { kind: 'unknown' }
      try {
        if (!(await live(call))) return { kind: 'unknown' }
        const input = await inputOf(call)
        return parseReconcile(
          await (connector.reconcile as (i: unknown, h: unknown) => unknown)(input, d.hostFor(connector)),
        )
      } catch (err) {
        failed(connector.id, 'reconcile', err)
        return { kind: 'unknown' }
      }
    },
  }
}
