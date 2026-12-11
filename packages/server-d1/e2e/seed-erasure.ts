// [[CORE904]] E2E seed: one connected mailbox of the workspace's first person and two captured threads, in this worktree's local D1 pair and R2 bucket
// (`getPlatformProxy` over the persisted state the dev server reads, as `seed-purge.ts` does). Every row is written by a production unit run in-process:
// `connectMailbox` (the connection and the mailbox's own identity) and `recordMessagesOperation` (threads, messages, interactions, files, and the contact and
// identity capture gives each outside address); nothing is read from Google and only the R2 object bytes are `put` directly. This file writes no row itself:
// its other statements are reads. The note, its link and the blocked sender are written by `erasure.e2e.ts` on the owner's session.
// T1 is between P and the mailbox only (one message, one attachment); T2 is between P, Q and the mailbox (kept, [[CORE875]] D6). [[CORE982]]: two meetings
// written by `syncCalendarEvent`, M1 between P and the mailbox and M2 between P, Q and the mailbox. Prints one line of JSON: the ids, P's address and
// name, when the seed started, the ids of the events an erasure of P must scrub that exist now, and the R2 keys.
//   pnpm exec tsx e2e/seed-erasure.ts <mailbox>
import { getPlatformProxy } from 'wrangler'
import { ScopeSet, recordMessagesOperation, sealToken, type CaptureMessage } from '@vibase/api'
import { execute, uuidv7 } from '@vibase/storage'
import { credentialStore, d1Binding, openControlDb, type D1Like } from '@vibase/storage-d1'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import { syncCalendarEvent } from '../../api/src/resources/calendar-events.js'
import { captureMessage, storedAttachment } from '../../api/src/test/capture-kit.js'
import { readDeployment } from '../src/init-deployment.js'

const [mailbox] = process.argv.slice(2)
if (!mailbox) throw new Error('usage: seed-erasure.ts <mailbox>')
const P = { address: 'penelope.vanish@elsewhere.test', name: 'Penelope Vanish' }
const Q = { address: 'quentin.stays@third.test', name: 'Quentin Stays' }

type Bucket = { put(key: string, value: string): Promise<unknown> }
const startedAt = new Date().toISOString()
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
  const connection = (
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

  const message = (label: string, others: (typeof P)[], attachments: number): CaptureMessage =>
    captureMessage(org, {
      external_id: `${label}-${uuidv7()}@e2e.test`,
      provider_message_id: `pm-${label}`,
      provider_thread_id: `pt-${label}`,
      subject: `E2E ${label}`,
      participants: [
        { kind: 'email', value: P.address, name: P.name, role: 'from' },
        { kind: 'email', value: mailbox, role: 'to' },
        ...others.map((o) => ({ kind: 'email' as const, value: o.address, name: o.name, role: 'cc' as const })),
      ],
      attachments: Array.from({ length: attachments }, (_, i) => storedAttachment(org, i, { sha256: 'e'.repeat(64) })),
    })
  const only = message('only-theirs', [], 1)
  const shared = message('with-others', [Q], 0)
  for (const m of [only, shared])
    await execute(
      binding,
      { kind: 'tenant', actorId: user.id, organizationId: org },
      recordMessagesOperation(env(), {
        source: { kind: 'connection', id: connection },
        channel: 'email',
        messages: [m],
      }),
    )

  const rows = async (sql: string, ...values: unknown[]) =>
    (
      await d1
        .prepare(sql)
        .bind(...values)
        .all()
    ).results as Record<string, string>[]
  const personOf = async (who: typeof P) => {
    const found = await rows(
      'select id, contact_id from identities where value = ? and deleted_at is null',
      who.address,
    )
    const row = found[0]
    if (found.length !== 1 || !row?.contact_id) throw new Error(`capture gave ${who.address} no contact`)
    return { ...who, contactId: row.contact_id, identityId: row.id! }
  }
  const threadOf = async (m: CaptureMessage) => {
    const [row] = await rows('select id, thread_id, content_key from messages where external_id = ?', m.external_id)
    const [interaction] = await rows('select id from interactions where message_id = ?', row!.id)
    const files = await rows(
      'select f.id, f.storage_key from files f join message_attachments a on a.file_id = f.id where a.message_id = ? order by a.position',
      row!.id,
    )
    const prefix = row!.content_key!
    const objects = [`${prefix}/v1/body.md`, `${prefix}/v1/original.eml`]
    const blobs = files.map((f) => `${f.storage_key}/blob`)
    for (const key of [...objects, ...blobs]) await proxy.env.BODIES.put(key, 'e2e')
    return {
      message: row!.id!,
      thread: row!.thread_id!,
      interaction: interaction!.id!,
      files: files.map((f) => f.id!),
      objects,
      blobs,
    }
  }
  const p = await personOf(P)
  const q = await personOf(Q)
  const t1 = await threadOf(only)
  const t2 = await threadOf(shared)
  const [own] = await rows('select id from identities where value = ? and deleted_at is null', mailbox)
  const meet = async (label: string, people: { identityId: string; name: string }[]) =>
    (
      await execute(
        binding,
        { kind: 'tenant', actorId: user.id, organizationId: org },
        syncCalendarEvent(env(), {
          connection_id: connection,
          external_id: label,
          title: `E2E ${label}`,
          start_at: '2027-01-05T10:00:00.000Z',
          end_at: '2027-01-05T10:30:00.000Z',
          all_day: false,
          status: 'confirmed',
          location: null,
          attendees: [
            { identity_id: own!.id!, role: 'organizer', response: 'accepted', name: null },
            ...people.map((x) => ({
              identity_id: x.identityId,
              role: 'attendee' as const,
              response: 'accepted' as const,
              name: x.name,
            })),
          ],
        }),
      )
    ).value.event.id
  const meetings = { only: await meet('meeting-only-theirs', [p]), shared: await meet('meeting-with-others', [p, q]) }
  // [[CORE875]] D14: every event of an erased record, and of the kept interaction that loses the person (D7). T2's message and thread keep theirs.
  const scrubbed = [
    p.contactId,
    p.identityId,
    t1.thread,
    t1.message,
    t1.interaction,
    ...t1.files,
    t2.interaction,
    meetings.only,
    meetings.shared,
  ]
  const events = await rows(
    `select id, resource_id from events where resource_id in (${scrubbed.map(() => '?').join(', ')}) order by id`,
    ...scrubbed,
  )
  const without = scrubbed.filter((id) => !events.some((e) => e.resource_id === id))
  console.log(
    JSON.stringify({
      mailbox,
      connection,
      p,
      q,
      t1,
      t2,
      meetings,
      ownIdentityId: own!.id!,
      startedAt,
      scrubbedEventIds: events.map((e) => e.id),
      // Records capture writes without an event of their own, so the run shows what the list does not cover.
      withoutEvents: without,
      gone: [...t1.objects, ...t1.blobs],
      kept: [...t2.objects, ...t2.blobs],
    }),
  )
} finally {
  await proxy.dispose()
}
