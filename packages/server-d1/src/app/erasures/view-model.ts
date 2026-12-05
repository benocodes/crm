// [[CORE880]] ([[CORE875]] D9, D11, D12, D26, D30): what the erasure page shows and sends, from the API's answers. Pure and dependency-free: no React.
// Every string from the vault is data, never markup.
import type { ErasureEntry, ErasurePreview, ErasureRecord, ErasureRequest } from '../session/types.js'

/** D30, in D26's words: what Vibase leaves to the owner. Shown on the preview and again once the erasure is done. */
export const LEFT_TO_YOU_TEXT =
  'Vibase does not search your notes, deals or messages for their name: find and remove mentions of them yourself. Also delete their data in Gmail and your other systems; mail left there can come back. Their do-not-contact setting and any block on their address are erased with them, and so is every custom record that requires their contact.'

/** D25, the API's own text (`erasures/descriptions.ts`; `erasures-real.test.ts` holds the two equal): the browser bundle never imports `@vibase/api`. */
export const OUT_OF_REACH_TEXT =
  'Out of reach of an erasure: D1 Time Travel can restore the database to a point before it until its retention lapses (up to 30 days on Workers Paid, 7 on Free), and a restore to before an erasure brings the person back and loses the record of it, so it has to be repeated. The mailbox at Google, agents’ own stores and webhook payloads already delivered are untouched. R2 keeps no versions (the buckets Vibase uses turn none on). A removed row’s bytes may stay in free database pages until reused.'

/** The marks of the shown preview, as `<type>:<id>`: erase items to keep, review items to erase. */
export interface Marks {
  keep: ReadonlySet<string>
  erase: ReadonlySet<string>
}
export const NO_MARKS: Marks = { keep: new Set(), erase: new Set() }
export const markKey = (entry: ErasureEntry): string => `${entry.type}:${entry.id}`

/** The items of each list that may be marked, in the preview's order. */
function choosable(preview: ErasurePreview): { keep: ErasureEntry[]; erase: ErasureEntry[] } {
  return {
    keep: preview.erase.flatMap((l) => l.items.filter((i) => i.keepable).map((i) => ({ type: l.type, id: i.id }))),
    erase: preview.review.flatMap((l) => l.items.filter((i) => i.erasable).map((i) => ({ type: l.type, id: i.id }))),
  }
}

/** 880.5: the marks the preview still offers, less those a refusal named. */
export function keptMarks(
  marks: Marks,
  preview: ErasurePreview,
  refused: readonly (ErasureEntry & { list: 'keep' | 'erase' })[] = [],
): Marks {
  const offered = choosable(preview)
  const of = (list: 'keep' | 'erase') => {
    const named = new Set(refused.filter((e) => e.list === list).map(markKey))
    return new Set(offered[list].map(markKey).filter((k) => marks[list].has(k) && !named.has(k)))
  }
  return { keep: of('keep'), erase: of('erase') }
}

/** What `erasures.create` is sent: the marked items of the shown preview and its counts, the confirmation as typed. */
export function requestBody(preview: ErasurePreview, marks: Marks, confirm: string): ErasureRequest {
  const offered = choosable(preview)
  return {
    contact_id: preview.person.contact_id,
    confirm,
    keep: offered.keep.filter((e) => marks.keep.has(markKey(e))),
    erase: offered.erase.filter((e) => marks.erase.has(markKey(e))),
    expected_counts: preview.counts,
  }
}

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** D12 (898.7): one of the values ignoring ASCII case only; nothing is trimmed. */
export const confirms = (typed: string, values: readonly string[]): boolean =>
  values.some((v) => asciiLower(v) === asciiLower(typed))

const TYPE_LABELS: Record<string, string> = {
  contacts: 'Contacts',
  identities: 'Addresses',
  threads: 'Conversations',
  messages: 'Messages',
  interactions: 'Logged interactions',
  notes: 'Notes',
  tasks: 'Tasks',
  deals: 'Deals',
  companies: 'Companies',
  files: 'Files',
}
const REASONS = { participant: 'they took part', linked: 'linked to them' } as const

export interface ItemView {
  id: string
  /** The `Marks` key. */
  key: string
  title: string
  choosable: boolean
  reasons: string[]
  /** Why a review item cannot be marked. */
  note: string | null
  marked: boolean
}
export interface GroupView {
  type: string
  label: string
  items: ItemView[]
  cut: string | null
}
export interface PreviewView {
  name: string
  addresses: string[]
  /** What the typed confirmation may equal: their identity values, or the contact id when they have none. */
  confirmValues: string[]
  team: string[]
  outside: string[]
  erase: GroupView[]
  erasedCounts: string[]
  keptCounts: string[]
  review: GroupView[]
  reviewCut: string | null
  blockers: string[]
  queued: string | null
}

const noteOf = (type: string): string =>
  type === 'deals' || type === 'companies'
    ? 'Edit or delete it yourself; an edit leaves its earlier values in its history.'
    : 'Another record refers to it, so it stays.'

const cutNote = (truncated: boolean, listed: number, total: number | undefined, rest: string): string | null =>
  truncated ? `Only the first ${listed} of ${total} are listed; ${rest}` : null

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Handles of two kinds may read alike, so every kind but email is named. */
const shownAddress = (i: { kind: string; value: string }): string =>
  i.kind === 'email' ? i.value : `${i.value} (${i.kind})`

export function buildPreviewView(preview: ErasurePreview, marks: Marks): PreviewView {
  const { counts, person, blockers, queued_ahead: queued } = preview
  const values = person.identities.map((i) => i.value)
  const item = (
    type: string,
    id: string,
    title: string | null,
    may: boolean,
    marked: ReadonlySet<string>,
    reasons: string[] = [],
    note: string | null = null,
  ): ItemView => {
    const key = markKey({ type, id })
    return { id, key, title: title ?? '(no title)', choosable: may, reasons, note, marked: marked.has(key) }
  }
  const erasedCounts = [
    [counts.participants, (n: number) => `Participant entries removed: ${n}`],
    [counts.links, (n: number) => `Links removed: ${n}`],
    [
      counts.blocked_senders,
      (n: number) =>
        `Blocked-sender entries: ${n}. Their block is erased too, so mail from that address is captured again.`,
    ],
    [counts.anchored_requests, (n: number) => `Action requests that stop naming their contact: ${n}`],
  ] as const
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
    erase: preview.erase.map((l) => ({
      type: l.type,
      label: TYPE_LABELS[l.type] ?? l.type,
      items: l.items.map((i) => item(l.type, i.id, i.title, i.keepable, marks.keep)),
      cut: cutNote(l.truncated, l.items.length, counts[`erase_${l.type}`], 'the others are erased too.'),
    })),
    erasedCounts: erasedCounts.flatMap(([n, line]) => (n ? [line(n)] : [])),
    keptCounts: [
      `Conversations with others: ${preview.keep_counts.threads}`,
      `Logged interactions with others: ${preview.keep_counts.interactions}`,
      `Action requests naming them: ${preview.keep_counts.action_requests}`,
      `Action executions naming them: ${preview.keep_counts.action_executions}`,
    ],
    review: preview.review.map((l) => ({
      type: l.type,
      label: TYPE_LABELS[l.type] ?? l.type,
      items: l.items.map((i) =>
        item(
          l.type,
          i.id,
          i.title,
          i.erasable,
          marks.erase,
          i.reasons.map((r) => REASONS[r]),
          i.erasable ? null : noteOf(l.type),
        ),
      ),
      cut: cutNote(l.truncated, l.items.length, counts[`review_${l.type}`], 'the others stay.'),
    })),
    reviewCut: preview.review_truncated ? 'Not every record to review is listed.' : null,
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
  kept: number
}

/** 880.6: ids only, so nothing here names the person; no other read is made for names. */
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
    kept: r.kept.length,
  }))
}
