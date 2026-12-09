import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, defineOperation, readAll, unit as prepared, uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { captureHistoryPage, type GmailSyncDeps } from '../channels/gmail/sync.js'
import { runPurge, runPurgeObjects } from '../connections/purge-engine.js'
import { runErasure, runErasureObjects } from '../erasures/engine.js'
import type { FormIngress } from '../forms/ingress-read.js'
import { captureFormSubmission } from '../forms/submission.js'
import { memoryObjectStore } from '../objects/store.js'
import { bytesOf, FakeChannel, type FakeMessageScript } from '../test/channels.js'
import { captureMessage, storedAttachment } from '../test/capture-kit.js'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { definitionsOf } from '../test/erasure-kit.js'
import { FakeGmail } from '../test/gmail.js'
import { gmailFixture } from '../test/gmail-fixtures.js'
import { seedGmailConnection } from '../test/gmail-sync.js'
import { FAKE_ENDPOINTS, FakeGoogle } from '../test/google.js'
import { allowDeletes, recordingObjectStore, type RecordingStore } from '../test/objects.js'
import { CONN1, FORM, OTHER, PURGE_AT, all, purgeKit, type PurgeKit } from '../test/purge-kit.js'
import { nodeStreams } from '../test/streams.js'
import { purgeMark, recordMessagesOperation, type CaptureInput, type CaptureSource } from './capture.js'
import { captureMessages, type PipelineContext } from './pipeline.js'
import { fileBlobKey, messageBodyKey, messageContentPrefix, messageOriginalKey } from './r2-keys.js'

// [[CHN864]] groups 3 and 4 (P4, P5; [[CHN857]] D16), [[CORE879]] group 2 ([[CORE875]] D24): capture never commits a reference to a key a purge or an
// erasure has yet to delete, and no interleaving of capture with either leaves a committed message or file row whose object is gone.
const NOW = '2026-10-22T10:00:00.000Z'
let e: Engine
let kit: PurgeKit
let store: RecordingStore
/** Runs once, just before the write of the first key it matches is passed to the store. */
let onWrite: { match: RegExp; run: (key: string) => Promise<void> } | null
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  onWrite = null
  const memory = memoryObjectStore()
  const fire = async (key: string) => {
    const hook = onWrite
    if (!hook?.match.test(key)) return
    onWrite = null
    await hook.run(key)
  }
  store = recordingObjectStore({
    ...memory,
    async put(key, body, opts) {
      await memory.put(key, body, opts)
      await fire(key)
    },
    async putStream(key, body, opts) {
      await memory.putStream(key, body, opts)
      await fire(key)
    },
  })
})

const ctx = (): PipelineContext => ({
  binding: e.binding,
  organizationId: e.organizationId,
  actorId: e.userId,
  objects: store,
  streams: nodeStreams(),
  clock: () => new Date(NOW),
  newId: () => uuidv7(),
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
})
const attached = (seed: number) => [{ name: 'a.bin', bytes: bytesOf(48, seed) }]
const X: FakeMessageScript = { providerMessageId: 'x', attachments: attached(7) }
/** Another message with the same attachment bytes. */
const Y: FakeMessageScript = { providerMessageId: 'y', attachments: attached(7) }
const pipe = (connection: string, script: FakeMessageScript) =>
  captureMessages(ctx(), new FakeChannel([script]), { id: connection }, [script.providerMessageId])

const run = () => ({ clock: () => new Date(PURGE_AT) })
const purgeRows = async () => {
  await kit.disconnect()
  const id = await kit.queue()
  expect(await runPurge(e.binding as D1Binding, id, run())).toEqual({ phase: 'rows_done' })
  return id
}
const purgeObjects = async (id: string) =>
  expect(await runPurgeObjects(e.binding as D1Binding, id, store, { check: allowDeletes })).toEqual({ phase: 'done' })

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
const count = async (table: string) => (await all(e, `select count(*) as n from "${table}"`))[0]!.n as number
const pending = async () =>
  (await all(e, 'select "key" from connection_purge_objects order by "key"')).map((r) => r.key)

/** Every committed message has its body and original, every `files` row its blob. Returns how many rows it looked at. */
const objectsOfEveryRow = async () => {
  const missing: string[] = []
  const messages = await all(e, 'select content_key, channel from messages where content_key is not null')
  const files = await all(e, 'select storage_key from files')
  const need = [
    ...messages.flatMap((m) => [
      messageBodyKey(m.content_key as string, 1),
      messageOriginalKey(m.content_key as string, 1, m.channel === 'form' ? 'json' : 'eml'),
    ]),
    ...files.map((f) => fileBlobKey(f.storage_key as string)),
  ]
  for (const key of need) if ((await store.get(key)) === null) missing.push(key)
  expect(missing).toEqual([])
  return { messages: messages.length, files: files.length }
}

/** A pending key as a purge chunk would have recorded it, under a purge of an account no connection holds. */
const seedPending = async (key: string, kind: 'message_prefix' | 'blob') => {
  const [purge] = await all(e, 'select id from connection_purges')
  const purgeId = (purge?.id as string | undefined) ?? (await kit.queue({ account_id: 'someone-else' }))
  await e
    .d1!.prepare('insert into connection_purge_objects (purge_id, "key", kind) values (?, ?, ?)')
    .bind(purgeId, key, kind)
    .run()
}
/** A pending key as an erasure chunk would have recorded it. */
const seedErasurePending = async (key: string, kind: 'message_prefix' | 'blob') => {
  const [found] = await all(e, 'select id from erasures')
  const erasureId = (found?.id as string | undefined) ?? uuidv7()
  if (!found) {
    const contact = uuidv7()
    await insertErasure(erasureId, [contact], [])
  }
  await e
    .d1!.prepare('insert into erasure_objects (erasure_id, "key", kind) values (?, ?, ?)')
    .bind(erasureId, key, kind)
    .run()
}
const insertErasure = (id: string, contactIds: string[], identityIds: string[]) =>
  e
    .d1!.prepare(
      'insert into erasures (id, contact_id, contact_ids, identity_ids, status, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      id,
      contactIds[0],
      JSON.stringify(contactIds),
      JSON.stringify(identityIds),
      'queued',
      e.userId,
      // After every seeded identity was last written, so the team is the team as it stands (878.16).
      '2099-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00.000Z',
    )
    .run()
const unpendAll = (key: string) =>
  Promise.all(
    ['connection_purge_objects', 'erasure_objects'].map((t) =>
      e.d1!.prepare(`delete from ${t} where "key" = ?`).bind(key).run(),
    ),
  )
const unpend = unpendAll
const jobs = [
  ['a purge', seedPending],
  ['an erasure', seedErasurePending],
] as const

/** The erasure of the person behind `jane@acme.test`, run to `rows_done`: their captured conversation with the owner goes. */
const defs = definitionsOf({}, {})
const markOperation = () =>
  defineOperation<number>({
    name: 'test.mark',
    mutates: false,
    reads: (qc) => ({ mark: readAll(purgeMark(qc)) }),
    build: (found) => prepared({ steps: [], events: [], decode: () => Number(found.all('mark')[0]!.mark) }),
  })
const eraseRows = async () => {
  const [identity] = await all(e, "select id, contact_id from identities where value = 'jane@acme.test'")
  const id = uuidv7()
  await insertErasure(id, [identity!.contact_id as string], [identity!.id as string])
  expect(await runErasure(e.binding as D1Binding, id, defs, run())).toEqual({ phase: 'rows_done' })
  return id
}
const eraseObjects = async (id: string) =>
  expect(await runErasureObjects(e.binding as D1Binding, id, defs, store, { check: allowDeletes })).toEqual({
    phase: 'done',
  })

describe('P4: a recordMessages unit refuses, at commit, to reference a pending key', () => {
  const connectionSource: CaptureSource = { kind: 'connection', id: OTHER }
  const formSource: CaptureSource = { kind: 'form', id: FORM }
  const input = (source: CaptureSource): CaptureInput => {
    const channel = source.kind === 'form' ? 'form' : 'email'
    return {
      source,
      channel,
      messages: [
        captureMessage(e.organizationId, {
          channel,
          ...(channel === 'form' ? { direction: 'inbound' } : {}),
          attachments: [storedAttachment(e.organizationId, 0)],
        }),
      ],
    }
  }
  const unit = (i: CaptureInput) => e.run(recordMessagesOperation(e.env({ as: 'user' }), i))

  it.each(
    jobs.flatMap(([job, seed]) =>
      (
        [
          ['content_key', 'message_prefix', 'a connection', connectionSource],
          ['storage_key', 'blob', 'a connection', connectionSource],
          ['content_key', 'message_prefix', 'a form', formSource],
          ['storage_key', 'blob', 'a form', formSource],
        ] as const
      ).map(([c, kind, s, source]) => [c, kind, s, job, source, seed] as const),
    ),
  )(
    'a pending %s (%s) with %s source, of %s: drift, nothing written; the same unit commits once the row is gone',
    async (_c, kind, _s, _j, source, seed) => {
      const i = input(source)
      const m = i.messages[0]!
      const key = kind === 'blob' ? m.attachments[0]!.file!.storage_key : m.content_key!
      await seed(key, kind)
      const before = await snapshot()
      await expect(unit(i)).rejects.toBeInstanceOf(UnitDriftError)
      expect(await snapshot()).toEqual(before)
      await unpend(key)
      await unit(i)
      expect(await count('messages')).toBe(1)
      expect(await count('files')).toBe(1)
    },
  )

  it.each(jobs)(
    'the form submission unit answers temporarily_unavailable for %s, writes nothing, and records it once the row is gone',
    async (_j, seed) => {
      const form: FormIngress = {
        form_id: FORM,
        name: 'Website',
        enabled: true,
        allowed_origins: [],
        email_field: 'email',
        phone_field: null,
        name_field: null,
        consent_text: null,
        challenge: 'turnstile',
      }
      const submissionId = uuidv7()
      const key = await messageContentPrefix(e.organizationId, 'form', submissionId)
      const submit = () =>
        captureFormSubmission(ctx(), {
          form,
          public_id: 'frm_x',
          fields: [{ name: 'email', value: 'lead@site.test' }],
          consent_given: false,
          anonymous_id: null,
          origin: 'https://site.test',
          content_type: 'application/json',
          received_at: NOW,
          submission_id: submissionId,
        })
      await seed(key, 'message_prefix')
      const before = await snapshot()
      await expect(submit()).rejects.toMatchObject({ status: 503, code: 'temporarily_unavailable' })
      expect(await snapshot()).toEqual(before)
      await unpend(key)
      await submit()
      expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 0 })
    },
  )

  it.each(
    jobs.flatMap(([job, seed]) =>
      (
        [
          ['content_key', /\/v1\/body\.md$/, 'message_prefix'],
          ['storage_key', /\/blob$/, 'blob'],
        ] as const
      ).map(([n, match, kind]) => [n, job, match, kind, seed] as const),
    ),
  )(
    'on the pipeline path, a %s that turns pending for %s after the content was stored: nothing written, then captured',
    async (_n, _j, match, kind, seed) => {
      let key = ''
      onWrite = {
        match,
        run: async (written) => {
          key = written.replace(kind === 'blob' ? /\/blob$/ : /\/v1\/body\.md$/, '')
          await seed(key, kind)
        },
      }
      const before = await snapshot()
      await expect(pipe(OTHER, X)).rejects.toBeInstanceOf(UnitDriftError)
      expect(await snapshot()).toEqual(before)
      await unpend(key)
      expect((await pipe(OTHER, X)).captured).toBe(1)
      expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
    },
  )

  it("another mailbox's recapture of a removed message waits for the objects phase, writing nothing, then commits readable", async () => {
    await pipe(CONN1, X)
    const purgeId = await purgeRows()
    expect(await pending()).toHaveLength(2)
    const [before, writes] = [await snapshot(), store.writes.length]
    await expect(pipe(OTHER, X)).rejects.toBeInstanceOf(UnitDriftError)
    expect(await snapshot()).toEqual(before)
    // Refused before the content is written as well: nothing lands under a prefix the objects phase is about to list.
    expect(store.writes).toHaveLength(writes)
    await purgeObjects(purgeId)
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it("the recapture of a message an erasure removed writes nothing until the erasure's objects phase, then commits readable", async () => {
    await pipe(CONN1, X)
    const erasureId = await eraseRows()
    expect((await all(e, 'select "key" from erasure_objects')).length).toBe(2)
    const [before, writes] = [await snapshot(), store.writes.length]
    await expect(pipe(OTHER, X)).rejects.toBeInstanceOf(UnitDriftError)
    expect(await snapshot()).toEqual(before)
    expect(store.writes).toHaveLength(writes)
    await eraseObjects(erasureId)
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it('a message re-decided under another id after its content was stored writes nothing under a pending prefix', async () => {
    const fallback = `gmail:${OTHER}:x`
    const key = await messageContentPrefix(e.organizationId, 'email', fallback)
    await seedPending(key, 'message_prefix')
    // While the first attempt stores its content, the same Message-ID lands with other content: the retry takes the fallback id, which is pending.
    onWrite = {
      match: /\/blob$/,
      run: async () => {
        await pipe(CONN1, { providerMessageId: 'x', markdown: 'another mail under the same id' })
      },
    }
    await expect(pipe(OTHER, X)).rejects.toBeInstanceOf(UnitDriftError)
    expect(store.writes.filter((w) => w.key.startsWith(`${key}/`))).toEqual([])
    expect(await count('messages')).toBe(1)
  })

  it("another mailbox's attachment with the SHA of a removed blob never reuses the pending key", async () => {
    await pipe(CONN1, X)
    const purgeId = await purgeRows()
    const blob = (await pending()).find((k) => k.includes('/files/'))!
    expect((await pipe(OTHER, Y)).captured).toBe(1)
    const [file] = await all(e, 'select storage_key from files')
    expect(file!.storage_key).not.toBe(blob)
    await purgeObjects(purgeId)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it('a Gmail history page is not marked done and its cursor does not move; the same mail is captured once the key is gone', async () => {
    const google = await FakeGoogle.create({ clientId: 'fake-client-id.apps.test', clientSecret: 'fake-client-secret' })
    const KEY = new Uint8Array(32).fill(3)
    const id = await seedGmailConnection(e, {
      key: KEY,
      keyVersion: 1,
      refreshToken: google.issueRefreshToken(),
      historyId: '1000',
      lastSyncedAt: NOW,
      sub: 'sub-page',
      mailbox: 'page@vibase.test',
    })
    const message = gmailFixture('plain', (s) => ({ ...s, id: 'g1', threadId: 't-g1' }))
    const gmail = new FakeGmail([message], { chunk: 2048 })
    gmail.history.push({ id: '1001', added: [{ id: 'g1', labels: ['INBOX'] }] })
    gmail.profile.historyId = '1010'
    const deps: GmailSyncDeps = {
      binding: e.binding,
      credentials: e.credentials!,
      organizationId: e.organizationId,
      objects: store,
      streams: nodeStreams(),
      clock: () => new Date(NOW),
      newId: () => uuidv7(),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      config: {
        clientId: 'fake-client-id.apps.test',
        clientSecret: 'fake-client-secret',
        credentialsKey: KEY,
        keyVersion: 1,
        backfillDays: 30,
        attachmentMaxBytes: 50 * 1024 * 1024,
      },
      endpoints: FAKE_ENDPOINTS,
      fetch: google.fetch,
      clientFor: (accessToken) => gmail.withToken(accessToken, (t) => google.isAccessToken(t)),
    }
    const externalId = message.resource.payload!.headers!.find((h) => h.name === 'Message-ID')!.value
    const key = await messageContentPrefix(e.organizationId, 'email', externalId.replace(/^<|>$/g, ''))
    await seedPending(key, 'message_prefix')
    const cursor = async () => (await e.rows('connection_sync_cursors')).find((r) => r.connection_id === id)!
    const before = await cursor()
    await expect(captureHistoryPage(deps, id)).rejects.toBeInstanceOf(UnitDriftError)
    expect(await cursor()).toEqual(before)
    expect(await count('messages')).toBe(0)
    await unpend(key)
    expect(await captureHistoryPage(deps, id)).toMatchObject({ outcome: 'page', captured: 1, history_id: '1010' })
    expect((await cursor()).cursor).toBe('1010')
  })
})

describe('P5: no interleaving of capture and a purge leaves a committed row without its object', () => {
  it('content written under a pending prefix that the objects phase then deletes and confirms is never committed', async () => {
    await pipe(CONN1, X)
    const purgeId = await purgeRows()
    onWrite = { match: /\/v1\/original\.eml$/, run: () => purgeObjects(purgeId) }
    await pipe(OTHER, X).catch((err) => expect(err).toBeInstanceOf(UnitDriftError))
    await objectsOfEveryRow()
  })

  it('a whole purge of the same message between the content write and the unit: refused, stored again, committed readable', async () => {
    onWrite = {
      match: /\/blob$/,
      run: async () => {
        await pipe(CONN1, X)
        await purgeObjects(await purgeRows())
      },
    }
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await all(e, 'select connection_id from message_sources')).toEqual([{ connection_id: OTHER }])
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it('a whole erasure of the same message between the content write and the unit: the mark moved, stored again, committed readable', async () => {
    onWrite = {
      match: /\/blob$/,
      run: async () => {
        await pipe(CONN1, X)
        await eraseObjects(await eraseRows())
      },
    }
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await all(e, 'select connection_id from message_sources')).toEqual([{ connection_id: OTHER }])
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it('a message judged already stored that a whole erasure removes before the unit is not inserted without content', async () => {
    await pipe(CONN1, X)
    e.betweenPlanAndCommit(async () => eraseObjects(await eraseRows()))
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  /** [[CORE879]]: the mark is raised in the unit that records the key, so a failure right after it still leaves it raised. */
  it('the unit that records an erasure key is the one that raises the purge mark', async () => {
    await pipe(CONN1, X)
    const mark = async () => (await e.run(markOperation())).value
    const before = await mark()
    const [identity] = await all(e, "select id, contact_id from identities where value = 'jane@acme.test'")
    const id = uuidv7()
    await insertErasure(id, [identity!.contact_id as string], [identity!.id as string])
    let committed = false
    const stopAfterRecording: D1Like = {
      prepare: (query: string) => {
        const p = e.d1!.prepare(query)
        return {
          bind: (...values: unknown[]) => {
            const bound = p.bind(...values)
            queries.set(bound, query)
            return bound
          },
          run: () => p.run(),
          all: () => p.all(),
          first: () => p.first(),
        } as D1PreparedLike
      },
      batch: async (statements: D1PreparedLike[]) => {
        if (committed) throw new Error('stopped')
        const result = await e.d1!.batch(statements)
        committed = statements.some((s) => /insert into "erasure_objects"/.test(queries.get(s) ?? ''))
        return result
      },
    }
    const queries = new WeakMap<object, string>()
    const binding = d1Binding(stopAfterRecording, {
      organizationId: e.organizationId,
      authProvider: LINK.authProvider,
      authOrgId: LINK.authOrgId,
    }) as D1Binding
    await expect(runErasure(binding, id, defs, run())).rejects.toThrow('stopped')
    expect((await all(e, 'select count(*) as n from erasure_objects'))[0]!.n).toBe(2)
    // One message and one file removed.
    expect((await mark()) - before).toBe(2)
  })

  it('a message judged already stored that a whole purge removes before the unit is not inserted without content', async () => {
    await pipe(CONN1, X)
    // The first unit of the run is the pre-check: the purge lands after it, before the capture unit plans.
    e.betweenPlanAndCommit(async () => purgeObjects(await purgeRows()))
    expect((await pipe(OTHER, X)).captured).toBe(1)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })

  it('a blob key read for reuse, removed and deleted before the commit, is not referenced', async () => {
    await pipe(CONN1, X)
    // Armed at Y's last content write: the next unit is Y's capture unit, which has read X's key for this SHA when the purge runs.
    onWrite = {
      match: /\/blob$/,
      run: async () => e.betweenPlanAndCommit(async () => purgeObjects(await purgeRows())),
    }
    expect((await pipe(OTHER, Y)).captured).toBe(1)
    expect(await objectsOfEveryRow()).toEqual({ messages: 1, files: 1 })
  })
})
