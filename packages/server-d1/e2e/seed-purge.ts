// [[CHN870]] E2E seed: two connected mailboxes of the workspace's first person with captured mail, in this worktree's local D1 pair and R2 bucket
// (`getPlatformProxy` over the persisted state the dev server reads, as `seed-connection.ts` does). The connect and the capture are the REAL programs run
// in-process (`connectMailbox`, `recordMessagesOperation`); nothing is read from Google. The objects under each message's prefix and at each blob are put
// as bytes. Mailbox A (the one purged) holds `aOnly` (two attachments), three more messages of its own and `shared`; mailbox B holds `shared` and `bOnly`,
// whose attachment has the SHA-256 of aOnly's second one, so capture gives both the same blob. Prints one line of JSON, the ids and R2 keys it made.
// [[CHN861]]: mailbox C (removed from the accounts page) holds ten messages of its own, the first with an attachment only C has and one with that shared
// SHA-256. Its eleven R2 keys go about two a tick (`maxKeys` 2), so one post-request kick cannot finish it and the page shows it being removed.
// [[CORE982]]: two meetings with an outside attendee, written by `syncCalendarEvent` in-process: one only A reports, one A and B report (one iCalendar UID).
//   pnpm exec tsx e2e/seed-purge.ts <mailbox A> <mailbox B> <mailbox C>
import { getPlatformProxy } from 'wrangler'
import { ScopeSet, recordMessagesOperation, sealToken, type CaptureMessage } from '@vibase/api'
import { execute, uuidv7 } from '@vibase/storage'
import { credentialStore, d1Binding, openControlDb, type D1Like } from '@vibase/storage-d1'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import { syncCalendarEvent } from '../../api/src/resources/calendar-events.js'
import { captureMessage, storedAttachment } from '../../api/src/test/capture-kit.js'
import { readDeployment } from '../src/init-deployment.js'

const C_MESSAGES = 10
const [mailboxA, mailboxB, mailboxC] = process.argv.slice(2)
if (!mailboxA || !mailboxB || !mailboxC) throw new Error('usage: seed-purge.ts <mailbox A> <mailbox B> <mailbox C>')
type Bucket = { put(key: string, value: string): Promise<unknown> }
const proxy = await getPlatformProxy<{ DB: D1Like; CONTROL_DB: D1Like; BODIES: Bucket }>({
  persist: true,
  remoteBindings: false,
})
try {
  const d1 = proxy.env.DB
  const link = await readDeployment(d1)
  if (!link) throw new Error('the local deployment is not initialised')
  const user = (await d1.prepare('select id from users order by created_at limit 1').first()) as { id: string } | null
  if (!user) throw new Error('no person in the workspace yet: sign up first')
  const org = link.organizationId
  const binding = d1Binding(d1, link)
  const env = () => ({
    actor: { id: user.id, kind: 'user' as const },
    organizationId: org,
    scopes: ScopeSet.parse([]),
    now: new Date(),
    newId: uuidv7,
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  })
  const connect = async (mailbox: string) =>
    (
      await connectMailbox({ binding, credentials: credentialStore(openControlDb(proxy.env.CONTROL_DB)) }, env(), {
        google_sub: `e2e-${mailbox}`,
        mailbox,
        own_addresses: [mailbox],
        granted_scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
        sealed: await sealToken(new Uint8Array(32).fill(5), 'refresh', crypto.getRandomValues(new Uint8Array(12))),
        key_version: 1,
        cursor: '1',
      })
    ).connection_id
  const a = await connect(mailboxA)
  const b = await connect(mailboxB)
  const c = await connect(mailboxC)

  const sha = (c: string) => c.repeat(64)
  const message = (label: string, shas: string[], to: string = mailboxA): CaptureMessage =>
    captureMessage(org, {
      external_id: `${label}-${uuidv7()}@e2e.test`,
      provider_message_id: `pm-${label}`,
      provider_thread_id: `pt-${label}`,
      subject: `E2E ${label}`,
      participants: [
        { kind: 'email', value: 'jane@elsewhere.test', role: 'from' },
        { kind: 'email', value: to, role: 'to' },
      ],
      attachments: shas.map((s, i) => storedAttachment(org, i, { sha256: s })),
    })
  const capture = async (m: CaptureMessage, connection: string) => {
    await execute(
      binding,
      { kind: 'tenant', actorId: user.id, organizationId: org },
      recordMessagesOperation(env(), {
        source: { kind: 'connection', id: connection },
        channel: 'email',
        messages: [m],
      }),
    )
  }
  const aOnly = message('a-only', [sha('a'), sha('b')])
  const shared = message('shared', [])
  const bOnly = message('b-only', [sha('b')])
  // More mail only A brought: with its keys, one kick's call budget cannot take the purge to done, so a second request meets it unfinished.
  const fillers = ['a-two', 'a-three', 'a-four'].map((label) => message(label, []))
  await capture(aOnly, a)
  for (const m of fillers) await capture(m, a)
  await capture(shared, a)
  await capture(shared, b)
  await capture(bOnly, b)
  const cMail = Array.from({ length: C_MESSAGES }, (_, i) =>
    message(`c-${i + 1}`, i === 0 ? [sha('c'), sha('b')] : [], mailboxC),
  )
  for (const m of cMail) await capture(m, c)

  const rows = async (sql: string, ...values: unknown[]) =>
    (
      await d1
        .prepare(sql)
        .bind(...values)
        .all()
    ).results as Record<string, string>[]
  const partsOf = async (m: CaptureMessage) => {
    const [row] = await rows('select id, thread_id, content_key from messages where external_id = ?', m.external_id)
    const [interaction] = await rows('select id from interactions where message_id = ?', row!.id)
    const files = await rows(
      'select f.id, f.storage_key from files f join message_attachments a on a.file_id = f.id where a.message_id = ? order by a.position',
      row!.id,
    )
    const prefix = row!.content_key!
    const objects = [`${prefix}/v1/body.md`, `${prefix}/v1/original.eml`]
    for (const key of [...objects, ...files.map((f) => `${f.storage_key}/blob`)]) await proxy.env.BODIES.put(key, 'e2e')
    return {
      message: row!.id!,
      thread: row!.thread_id!,
      interaction: interaction!.id!,
      files: files.map((f) => f.id!),
      objects,
      blobs: files.map((f) => `${f.storage_key}/blob`),
    }
  }
  const parts = { aOnly: await partsOf(aOnly), shared: await partsOf(shared), bOnly: await partsOf(bOnly) }
  const more = []
  for (const m of fillers) more.push(await partsOf(m))
  const cParts = []
  for (const m of cMail) cParts.push(await partsOf(m))
  const [onlyC, withB] = cParts[0]!.blobs
  if (withB !== parts.bOnly.blobs[0]) throw new Error("capture did not give C's attachment the shared blob")
  const [solo, sharedBlob] = parts.aOnly.blobs
  if (sharedBlob !== parts.bOnly.blobs[0]) throw new Error('capture did not give the two attachments one blob')
  const [jane] = await rows("select id from identities where value = 'jane@elsewhere.test' and deleted_at is null")
  const meet = async (connection: string, label: string) =>
    (
      await execute(
        binding,
        { kind: 'tenant', actorId: user.id, organizationId: org },
        syncCalendarEvent(env(), {
          connection_id: connection,
          external_id: `${label}-${connection}`,
          ical_uid: `${label}@e2e.test`,
          title: `E2E ${label}`,
          start_at: '2027-01-05T10:00:00.000Z',
          end_at: '2027-01-05T10:30:00.000Z',
          all_day: false,
          status: 'confirmed',
          location: null,
          attendees: [{ identity_id: jane!.id!, role: 'organizer', response: 'accepted', name: 'Jane' }],
        }),
      )
    ).value.event.id
  const meetings = { aOnly: await meet(a, 'meeting-a'), shared: await meet(a, 'meeting-shared') }
  if ((await meet(b, 'meeting-shared')) !== meetings.shared) throw new Error('the two reports are not one meeting')

  const removedParts = [parts.aOnly, ...more]
  const removedIds = [...removedParts.flatMap((p) => [p.message, p.thread, p.interaction, ...p.files]), meetings.aOnly]
  const events = await rows(
    `select count(*) as n from events where resource_id in (${removedIds.map(() => '?').join(', ')})`,
    ...removedIds,
  )
  console.log(
    JSON.stringify({
      a: { id: a, mailbox: mailboxA },
      b: { id: b, mailbox: mailboxB },
      c: { id: c, mailbox: mailboxC },
      cRemoved: { messages: cParts.length, files: 2 },
      goneC: [...cParts.flatMap((p) => p.objects), onlyC],
      ...parts,
      meetings,
      removedIds,
      removedMessages: removedParts.length,
      removedEvents: Number(events[0]!.n),
      gone: [...removedParts.flatMap((p) => p.objects), solo],
      kept: [sharedBlob, ...parts.shared.objects, ...parts.bOnly.objects],
    }),
  )
} finally {
  await proxy.dispose()
}
