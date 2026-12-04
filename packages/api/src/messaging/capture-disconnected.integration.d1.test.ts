import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { captureMessage, ensureConnection, runCapture, storedAttachment } from '../test/capture-kit.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { recordMessagesOperation, type CaptureInput } from './capture.js'

// [[CHN857]] D3, group 1: a connection-sourced capture unit asserts at commit that its connection is live.
const CONN = uuidv7()
const OTHER = uuidv7()
const FORM = uuidv7()
const AT = '2026-10-22T11:00:00.000Z'

let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  await e.insert('identities', { kind: 'email', value: 'owner@vibase.test', contact_id: null, own: true })
  await ensureConnection(e.binding, e, CONN)
  await ensureConnection(e.binding, e, OTHER)
})

const TABLES = [
  'messages',
  'threads',
  'message_sources',
  'thread_sources',
  'interactions',
  'interaction_participants',
  'files',
  'message_attachments',
  'contacts',
  'identities',
  'events',
] as const
const snapshot = async () =>
  Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await e.rows(t)).map((r) => r.id)])))
const disconnect = (id: string) => () => e.update('connections', id, { deleted_at: AT })
const mail = (
  source: string,
  messages = [captureMessage(e.organizationId, { attachments: [storedAttachment(e.organizationId, 0)] })],
): CaptureInput => ({
  source: { kind: 'connection', id: source },
  channel: 'email',
  messages,
})
const run = (input: CaptureInput) => e.run(recordMessagesOperation(e.env({ as: 'user' }), input))

describe('a capture unit whose connection is disconnected between plan and commit (D3)', () => {
  it('writes nothing: no messages, threads, sources, interactions, participants, files, contacts, identities or events', async () => {
    const before = await snapshot()
    e.betweenPlanAndCommit(disconnect(CONN))
    await expect(run(mail(CONN))).rejects.toBeInstanceOf(UnitDriftError)
    expect(await snapshot()).toEqual(before)
  })

  it('the same input on a live connection commits', async () => {
    await run(mail(CONN))
    for (const t of TABLES) expect((await e.rows(t)).length, t).toBeGreaterThan(0)
  })

  it('a chunk of messages already stored writes no source for the disconnected connection', async () => {
    const m = captureMessage(e.organizationId)
    await runCapture(e, mail(OTHER, [m]))
    const before = await snapshot()
    e.betweenPlanAndCommit(disconnect(CONN))
    await expect(run(mail(CONN, [m]))).rejects.toBeInstanceOf(UnitDriftError)
    expect(await snapshot()).toEqual(before)
  })

  it('a unit planned after the disconnect writes nothing either', async () => {
    await disconnect(CONN)()
    const before = await snapshot()
    await expect(run(mail(CONN))).rejects.toBeInstanceOf(UnitDriftError)
    expect(await snapshot()).toEqual(before)
  })

  it('a form-sourced unit is unaffected by a disconnect', async () => {
    await e.insert('principals', { id: FORM, kind: 'agent', created_at: '2026-10-22T08:00:00.000Z' })
    await e.insert('agents', { id: FORM, name: 'form agent', scopes: [] })
    await e.insert('forms', {
      id: FORM,
      name: 'Website',
      public_id: `frm_${'1'.repeat(26)}`,
      enabled: true,
      email_field: 'email',
      phone_field: null,
      name_field: null,
      consent_text: null,
    })
    e.betweenPlanAndCommit(disconnect(CONN))
    await run({
      source: { kind: 'form', id: FORM },
      channel: 'form',
      messages: [
        captureMessage(e.organizationId, {
          channel: 'form',
          direction: 'inbound',
          participants: [{ kind: 'email', value: 'lead@site.test', role: 'from' }],
        }),
      ],
    })
    expect(await e.rows('messages')).toHaveLength(1)
    expect(await e.rows('message_sources')).toEqual([expect.objectContaining({ form_id: FORM, connection_id: null })])
  })
})
