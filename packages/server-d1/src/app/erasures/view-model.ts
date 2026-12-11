// [[CORE880]] ([[CORE875]] D11, D12, D26, D30) and [[CORE921]] (D26 as amended, 921.13, 921.38): what the erasure page shows and sends, from the API's answers.
// The preview is counts: one line per record type, whatever the numbers, and nothing to choose. Pure and dependency-free: no React.
// Every string from Vibase is data, never markup.
import type { ErasurePreview, ErasureRecord, ErasureRequest } from '../session/types.js'

/** D30, the API's own text (`erasures/descriptions.ts`; `erasures-real.test.ts` holds the two equal): the browser bundle never imports `@vibase/api`. */
export const LEFT_TO_YOU_TEXT =
  'Left to you: kept records may still mention the person, and Vibase does not search free text for them, so find and remove mentions of them yourself (in notes, tasks, deals, companies, custom fields and the text of kept messages). Delete the person’s data in Gmail and in every other system that feeds Vibase or holds a copy. Mail left in Gmail can be captured again by a later sync or reconnect, and new mail with them is captured as anyone’s. An opt-out on the contact (do not contact) and a blocked-sender entry for their address are erased with them, so they no longer stop mail or sends. A custom record that requires the person’s contact (a required reference, at any depth) is erased with them, and the preview counts them by type.'

/** D25, the API's own text (`erasures/descriptions.ts`; `erasures-real.test.ts` holds the two equal). */
export const OUT_OF_REACH_TEXT =
  'Out of reach of an erasure: D1 Time Travel can restore the database to a point before it until its retention lapses (up to 30 days on Workers Paid, 7 on Free), and a restore to before an erasure brings the person back and loses the record of it, so it has to be repeated. The mailbox at Google, agents’ own stores and webhook payloads already delivered are untouched. R2 keeps no versions (the buckets Vibase uses turn none on). A removed row’s bytes may stay in free database pages until reused.'

/** D26: said beside what is kept. */
export const STILL_MENTIONED = 'Kept records may still mention them.'

/** What `erasures.create` is sent (921.9): the contact, the confirmation as typed and the shown preview's counts, nothing else. */
export function requestBody(preview: ErasurePreview, confirm: string): ErasureRequest {
  return { contact_id: preview.person.contact_id, confirm, expected_counts: preview.counts }
}

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** D12 (898.7): one of the values ignoring ASCII case only; nothing is trimmed. */
export const confirms = (typed: string, values: readonly string[]): boolean =>
  values.some((v) => asciiLower(v) === asciiLower(typed))

/** A record type as the page names it; a custom object goes by its table name. */
const TYPE_LABELS: Record<string, string> = {
  contacts: 'Contacts',
  identities: 'Addresses',
  threads: 'Conversations',
  messages: 'Messages',
  interactions: 'Logged interactions',
  calendar_events: 'Meetings',
  notes: 'Notes',
  tasks: 'Tasks',
  deals: 'Deals',
  companies: 'Companies',
  files: 'Files',
  tags: 'Tags',
  action_requests: 'Action requests naming them',
  action_executions: 'Action executions naming them',
}

/** 921.38: numbers grouped by thousands, the same on every machine. */
const grouped = new Intl.NumberFormat('en-US')
const count = (n: number, one: string, many: string) => `${grouped.format(n)} ${n === 1 ? one : many}`

/** One line per type with a non-zero count, `first` in their order, then the rest in the answer's (D26). */
function typeLines(counts: Record<string, number>, first: readonly string[] = []): string[] {
  const types = [
    ...first.filter((t) => Object.hasOwn(counts, t)),
    ...Object.keys(counts).filter((t) => !first.includes(t)),
  ]
  return types.flatMap((t) => (counts[t] ? [`${TYPE_LABELS[t] ?? t}: ${grouped.format(counts[t])}`] : []))
}

/** D26: what is taken out of what is kept, as one line; null when nothing is. */
function clearedLine(cleared: Record<string, number>): string | null {
  const parts = [
    cleared.participants ? count(cleared.participants, 'participant entry', 'participant entries') : null,
    cleared.links ? count(cleared.links, 'link', 'links') : null,
    cleared.blocked_senders
      ? `${count(cleared.blocked_senders, 'blocked-sender entry', 'blocked-sender entries')} (the block on their address is erased too, so mail from it is captured again)`
      : null,
    cleared.anchored_requests
      ? `${count(cleared.anchored_requests, 'action request', 'action requests')} that stop naming their contact`
      : null,
    cleared.references_to_null ? `${count(cleared.references_to_null, 'reference', 'references')} set to empty` : null,
  ].filter((p) => p !== null)
  return parts.length > 0 ? `Taken out of what is kept: ${parts.join(', ')}` : null
}

export interface PreviewView {
  name: string
  addresses: string[]
  /** What the typed confirmation may equal: their identity values, or the contact id when they have none. */
  confirmValues: string[]
  team: string[]
  outside: string[]
  /** One line per record type to erase, the person's contacts and addresses first. */
  erased: string[]
  /** One line per kept record type. */
  kept: string[]
  cleared: string | null
  blockers: string[]
  queued: string | null
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Handles of two kinds may read alike, so every kind but email is named. */
const shownAddress = (i: { kind: string; value: string }): string =>
  i.kind === 'email' ? i.value : `${i.value} (${i.kind})`

export function buildPreviewView(preview: ErasurePreview): PreviewView {
  const { counts, person, blockers, queued_ahead: queued } = preview
  const values = person.identities.map((i) => i.value)
  const ahead = [
    queued.purges ? plural(queued.purges, 'mailbox removal', 'mailbox removals') : null,
    queued.erasures ? plural(queued.erasures, 'erasure', 'erasures') : null,
  ].filter((x) => x !== null)
  return {
    name: person.name ?? '(no name)',
    addresses: person.identities.map(shownAddress),
    confirmValues: values.length > 0 ? values : [person.contact_id],
    team: preview.team.map(shownAddress),
    outside: preview.outside.map((i) => (i.contact_name ? `${shownAddress(i)}, ${i.contact_name}` : shownAddress(i))),
    erased: typeLines(counts.erase, ['contacts', 'identities']),
    kept: typeLines(counts.keep),
    cleared: clearedLine(counts.cleared),
    blockers: [
      ...blockers.archived_references.map(
        (r) =>
          `The archived field ${r.object}.${r.field} still refers to them (${r.count}): declare it again, then preview again.`,
      ),
      ...blockers.connections.map((c) => {
        const address = person.identities.find((i) => i.id === c.identity_id)?.value ?? c.identity_id
        return `A mailbox connection uses ${address}: detach the address from the contact, mark it as your own, then preview again.`
      }),
    ],
    queued: ahead.length > 0 ? `Waiting ahead of it: ${ahead.join(' and ')}. They run first.` : null,
  }
}

export { JOB_RETRYING } from '../accounts/view-model.js'
export const STATUS_TEXT = { queued: 'Queued', done: 'Done' } as const

/** The newest 50 (880.6), newest first: what is already shown, with each record given laid over it. */
export function upsertRecords(records: readonly ErasureRecord[], ...given: ErasureRecord[]): ErasureRecord[] {
  const byId = new Map([...records, ...given].map((r) => [r.id, r]))
  return [...byId.values()]
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    .slice(0, 50)
}

export interface PastRow {
  id: string
  date: string
  status: 'Queued' | 'Done'
  by: 'You' | 'Another owner'
  /** [[CORE932]] D12: queued and failing; the row says Vibase is retrying. */
  retrying: boolean
}

/** 880.6, 921.30: date, by whom and status; ids only, so nothing here names the person, and no other read is made for names. */
export function buildPastRows(
  records: readonly ErasureRecord[],
  userId: string,
  formatDate: (iso: string) => string,
): PastRow[] {
  return records.map((r) => ({
    id: r.id,
    date: formatDate(r.created_at),
    status: STATUS_TEXT[r.status],
    by: r.created_by === userId ? 'You' : 'Another owner',
    retrying: r.status === 'queued' && !!r.failure,
  }))
}
