import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { defineOperation, step, unit, uuidv7, type PreparedOperation } from '@vibase/storage'
import { eventSetStatement as eventSet } from '../outbox.js'
import { ApiError } from '../errors.js'
import { mergeOperation } from '../identity/merge.js'
import { files } from '../resources/files.js'
import { contacts } from '../resources/contacts.js'
import { identities } from '../resources/identities.js'
import { interactions } from '../resources/interactions.js'
import { messages } from '../resources/messages.js'
import { threads } from '../resources/threads.js'
import { openEngines, type Engine, type EngineName } from '../test/engines.js'
import { foreignTenant, identityKit, type IdentityKit } from '../test/identity-kit.js'
import { seedConversation, type ConversationOpts } from '../test/messaging-kit.js'
import { afterOf, createOperation, deleteOperation, listOperation } from './crud.js'
import type { PreparedResource } from './definition.js'

// CORE25 cycle 1 acceptance on both engines: records with embedded children, custom filters, event `after` that carries
// the embeds, the link resources and their conflict/reference rules. Fixtures are direct inserts (P9).
/** The suite body: one instance per engine entry file (`*.d1.test.ts`, `*.postgres.test.ts`). */
export function engineSuite(engineName: EngineName): void {
  let engines: Engine[]
  beforeAll(async () => {
    engines = await openEngines([engineName])
  })
  afterAll(async () => {
    for (const e of engines) await e.close()
  })

  describe.each([engineName])('messaging resources on %s', (name) => {
    let e: Engine
    let k: IdentityKit
    const seed = (opts: ConversationOpts = {}) => seedConversation((table, row) => e.insert(table, row), opts)
    const get = (def: PreparedResource<any, any>, id: string) => k.get(def, id)
    const list = (def: PreparedResource<any, any>, filters: Record<string, string> = {}) => k.list(def, filters)
    const ids = (page: { data: Array<Record<string, any>> }) => page.data.map((r) => r.id as string).sort()
    const identityOf = async (value: string, contactId?: string) => {
      const contact = contactId ? { id: contactId } : await k.contact({})
      const identity = await k.identity({ kind: 'email', value, contact_id: contact.id })
      return { contactId: contact.id as string, identityId: identity.id as string }
    }

    beforeAll(() => {
      e = engines.find((x) => x.name === name)!
    })
    beforeEach(async () => {
      await e.reset()
      k = identityKit(e)
    })

    describe('records', () => {
      it('message record shape: attachments ordered by position, numbers and booleans decoded, hidden columns absent', async () => {
        const s = await seed({
          attachments: [
            { position: 2, size_bytes: 52_428_800, inline: true },
            { position: 0 },
            { position: 1, failed: true },
          ],
        })
        const m = await get(messages, s.messageId)
        expect(Object.keys(m).sort()).toEqual(
          [
            'id',
            'thread_id',
            'channel',
            'kind',
            'external_id',
            'in_reply_to',
            'occurred_at',
            'preview',
            'version',
            'retracted_at',
            'attachments',
            'created_by',
            'created_at',
          ].sort(),
        )
        expect(m).not.toHaveProperty('author')
        expect(m.version).toBe(1)
        expect(m.attachments.map((a: any) => a.position)).toEqual([0, 1, 2])
        expect(m.attachments[0]).toMatchObject({ type: 'file', fetch_status: 'stored', inline: false })
        expect(typeof m.attachments[0].size_bytes).toBe('number')
        expect(m.attachments[1]).toMatchObject({ fetch_status: 'failed', file_id: null })
        expect(m.attachments[2]).toMatchObject({ size_bytes: 52_428_800, inline: true })
        expect(typeof m.attachments[2].inline).toBe('boolean')
        for (const a of m.attachments) {
          expect(Object.keys(a).sort()).toEqual([
            'content_id',
            'fetch_status',
            'file_id',
            'id',
            'inline',
            'mime_type',
            'name',
            'position',
            'size_bytes',
            'type',
          ])
        }
      })

      it('a reaction has no attachments: [] and not null', async () => {
        const s = await seed({ kind: 'reaction' })
        expect((await get(messages, s.messageId)).attachments).toEqual([])
      })

      it('interaction record: participants ordered by role then identity id', async () => {
        const a = await identityOf('a@acme.test')
        const b = await identityOf('b@acme.test')
        const c = await identityOf('c@acme.test')
        const s = await seed({
          participants: [
            { identityId: b.identityId, role: 'to', name: 'Bee' },
            { identityId: a.identityId, role: 'from', name: 'Ay' },
            { identityId: c.identityId, role: 'cc' },
          ],
        })
        const i = await get(interactions, s.interactionId!)
        expect(Object.keys(i).sort()).toEqual(
          [
            'id',
            'kind',
            'channel',
            'direction',
            'occurred_at',
            'origin',
            'summary',
            'external_ref',
            'thread_id',
            'message_id',
            'participants',
            'created_by',
            'created_at',
            'updated_at',
          ].sort(),
        )
        expect(i.participants).toEqual([
          { identity_id: c.identityId, role: 'cc', name: null },
          { identity_id: a.identityId, role: 'from', name: 'Ay' },
          { identity_id: b.identityId, role: 'to', name: 'Bee' },
        ])
        expect(i.message_id).toBe(s.messageId)
      })

      it('files record: size_bytes is a number, storage_key is absent', async () => {
        const s = await seed({ attachments: [{ position: 0, size_bytes: 52_428_800 }] })
        const f = await get(files, s.fileIds[0]!)
        expect(f.size_bytes).toBe(52_428_800)
        expect(typeof f.size_bytes).toBe('number')
        expect(Object.keys(f).sort()).toEqual(
          ['id', 'name', 'mime_type', 'size_bytes', 'sha256', 'created_by', 'created_at'].sort(),
        )
      })

      it('threads record', async () => {
        const s = await seed({ subject: 'Hello' })
        const t = await get(threads, s.threadId)
        expect(Object.keys(t).sort()).toEqual(['id', 'channel', 'subject', 'created_by', 'created_at'].sort())
        expect(t).toMatchObject({ channel: 'email', subject: 'Hello' })
      })

      it('list embeds: every item carries its ordered attachments; the cursor is the keyset of every list', async () => {
        for (let i = 0; i < 3; i++) await seed({ attachments: [{ position: 1 }, { position: 0 }] })
        const page = await list(messages)
        expect(page.data).toHaveLength(3)
        for (const m of page.data) expect(m.attachments.map((a: any) => a.position)).toEqual([0, 1])
        const first = await k.run((env) => listOperation(messages, env, { limit: 2 }))
        expect(first.data).toHaveLength(2)
        expect(first.next_cursor).toBe(first.data[1]!.id)
        const second = await k.run((env) => listOperation(messages, env, { limit: 2, after: first.next_cursor! }))
        expect(second.data).toHaveLength(1)
        expect(second.next_cursor).toBeNull()
      })
    })

    describe('filters', () => {
      it('messages: thread_id, kind, external_id, in_reply_to', async () => {
        const t1 = await seed({ externalId: 'one@acme.test' })
        const t2 = await seed({ externalId: 'two@acme.test', kind: 'reaction', inReplyTo: 'one@acme.test' })
        const sameThread = await seed({ externalId: 'three@acme.test', threadId: t1.threadId })
        expect(ids(await list(messages, { thread_id: t1.threadId }))).toEqual(
          [t1.messageId, sameThread.messageId].sort(),
        )
        expect(ids(await list(messages, { kind: 'reaction' }))).toEqual([t2.messageId])
        expect(ids(await list(messages, { external_id: 'two@acme.test' }))).toEqual([t2.messageId])
        expect(ids(await list(messages, { in_reply_to: 'one@acme.test' }))).toEqual([t2.messageId])
        expect(ids(await list(messages, { channel: 'email' }))).toHaveLength(3)
        expect(ids(await list(threads, { channel: 'email' }))).toHaveLength(2)
      })

      it('interactions: column filters', async () => {
        const a = await seed({ direction: 'inbound' })
        const b = await seed({ direction: 'outbound' })
        expect(ids(await list(interactions, { direction: 'outbound' }))).toEqual([b.interactionId])
        expect(ids(await list(interactions, { thread_id: a.threadId }))).toEqual([a.interactionId])
        expect(ids(await list(interactions, { message_id: b.messageId }))).toEqual([b.interactionId])
      })

      it('files: sha256', async () => {
        const s = await seed({ attachments: 2 })
        const f = await get(files, s.fileIds[0]!)
        expect(ids(await list(files, { sha256: f.sha256 }))).toEqual([s.fileIds[0]])
      })

      it('custom filter identity_id, also upper-cased', async () => {
        const a = await identityOf('a@acme.test')
        const b = await identityOf('b@acme.test')
        const c = await identityOf('c@acme.test')
        const i1 = await seed({
          participants: [
            { identityId: a.identityId, role: 'from' },
            { identityId: b.identityId, role: 'to' },
          ],
        })
        await seed({ participants: [{ identityId: c.identityId, role: 'from' }] })
        expect(ids(await list(interactions, { identity_id: b.identityId }))).toEqual([i1.interactionId])
        expect(ids(await list(interactions, { identity_id: b.identityId.toUpperCase() }))).toEqual([i1.interactionId])
      })

      describe('custom filter contact_id', () => {
        let K: string
        let A: string
        let A2: string
        let i1: string
        let i2: string
        let i3: string
        beforeEach(async () => {
          const a = await identityOf('a@acme.test')
          K = a.contactId
          A = a.identityId
          A2 = (await identityOf('a2@acme.test', K)).identityId
          const other = await identityOf('other@acme.test')
          i1 = (await seed({ participants: [{ identityId: A, role: 'from' }] })).interactionId!
          i2 = (await seed({ participants: [{ identityId: A2, role: 'to' }] })).interactionId!
          i3 = (await seed({ participants: [{ identityId: other.identityId, role: 'from' }] })).interactionId!
        })

        it('finds interactions of any live identity of the contact', async () => {
          expect(ids(await list(interactions, { contact_id: K }))).toEqual([i1, i2].sort())
          expect(i3).toBeDefined()
        })

        it('follows a merge: the survivor owns the interactions, the tombstoned source none', async () => {
          const S = await k.contact({})
          await k.run((env) => mergeOperation(env, S.id, K))
          expect(ids(await list(interactions, { contact_id: S.id }))).toEqual([i1, i2].sort())
          expect(ids(await list(interactions, { contact_id: K }))).toEqual([])
        })

        it('ignores a deleted identity', async () => {
          await k.run((env) => deleteOperation(identities, env, A2))
          expect(ids(await list(interactions, { contact_id: K }))).toEqual([i1])
        })

        it('a bad value is 400 validation_error', () => {
          let err: unknown
          try {
            k.env()
            listOperation(interactions, k.env(), { filters: { contact_id: 'nope' } })
          } catch (x) {
            err = x
          }
          expect(err).toBeInstanceOf(ApiError)
          expect(err).toMatchObject({ status: 400, code: 'validation_error' })
        })
      })

      if (name === 'postgres') {
        it('a custom filter never reaches another organisation (the foreign identity and interaction exist)', async () => {
          const f = await foreignTenant(e)
          const contact = await f.run(createOperation(contacts, f.env(), {}))
          const identity = await f.run(
            createOperation(identities, f.env(), { kind: 'email', value: 'x@foreign.test', contact_id: contact.id }),
          )
          const foreignInsert = (table: string, row: Record<string, unknown>) =>
            e.insert(table, { ...row, created_by: f.userId })
          await seedConversation(foreignInsert, { participants: [{ identityId: identity.id, role: 'from' }] })
          expect(ids(await list(interactions, { identity_id: identity.id }))).toEqual([])
          expect(ids(await list(interactions, { contact_id: contact.id }))).toEqual([])
        })
      }
    })

    describe('events carry the embeds in `after`', () => {
      const setEvent = (
        def: PreparedResource<any, any>,
        resourceId: string,
        eventId: string,
      ): PreparedOperation<null> =>
        defineOperation<null>({
          name: 'test.event_after',
          mutates: true,
          reads: () => ({}),
          build: (_found, qc) =>
            unit({
              steps: [
                step(
                  eventSet(qc, {
                    at: '2026-10-28T10:00:00.000Z',
                    actorId: e.userId,
                    type: `${def.eventName}.updated`,
                    resourceType: def.eventName,
                    after: afterOf(def),
                    rows: [{ eventId, resourceId, before: null }],
                  }),
                  'first-event',
                ),
              ],
              events: [{ id: eventId, type: `${def.eventName}.updated`, resourceType: def.eventName, resourceId }],
              decode: () => null,
            }),
        })

      it('a message: after deep-equals the get record, attachments ordered', async () => {
        const s = await seed({ attachments: [{ position: 1 }, { position: 0, size_bytes: 52_428_800 }] })
        const eventId = uuidv7()
        await e.run(setEvent(messages, s.messageId, eventId))
        const ev = (await e.rows('events')).find((x) => x.id === eventId)!
        expect(ev.after).toEqual(await get(messages, s.messageId))
        expect(ev.after.attachments.map((a: any) => a.position)).toEqual([0, 1])
        expect(typeof ev.after.attachments[0].inline).toBe('boolean')
      })

      it('an interaction: after deep-equals the get record', async () => {
        const a = await identityOf('a@acme.test')
        const b = await identityOf('b@acme.test')
        const s = await seed({
          participants: [
            { identityId: b.identityId, role: 'to' },
            { identityId: a.identityId, role: 'from' },
          ],
        })
        const eventId = uuidv7()
        await e.run(setEvent(interactions, s.interactionId!, eventId))
        const ev = (await e.rows('events')).find((x) => x.id === eventId)!
        expect(ev.after).toEqual(await get(interactions, s.interactionId!))
        expect(ev.after.participants).toHaveLength(2)
        for (const p of ev.after.participants) expect(Object.keys(p).sort()).toEqual(['identity_id', 'name', 'role'])
      })
    })
  })
}
