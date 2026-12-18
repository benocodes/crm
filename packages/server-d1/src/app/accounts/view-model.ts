// [[UI467]] D2, D3, D10, D12, P1, P3 ([[UI458]]): the Connected accounts page's logic as a pure view model: rows split and ordered, each row's title, meta, status and actions, and the page's access. No DOM, no network; the view takes `now` for the relative time.
// [[CHN861]] ([[CHN857]] D22) adds Disconnected mailboxes, the Remove mailbox and mail action and a purge's status on a row.
import type { ConnectionPurgeRecord, ConnectionRecord, PurgeCounts } from '../session/types.js'

export type AccountAction = 'settings' | 'sync' | 'reconnect' | 'disconnect' | 'purge'
export interface AccountRowModel {
  id: string
  /** The person's own mailbox (`owner_id` is theirs). */
  own: boolean
  title: string
  meta: string[]
  status: { text: string; tone: 'neutral' | 'warning' }
  /** [[UI468]] P4, in this order: Settings (read), Sync now (write, active rows), Reconnect (write, own non-active rows), Disconnect (write), then Remove (861.2). A disconnected row offers Remove or nothing. */
  actions: AccountAction[]
  /** [[CHN861]]: the unfinished purge the page follows; absent when nothing is being removed. */
  pollPurgeId?: string
}
export interface AccountsView {
  /** D12: `connections:read`. Without it the page shows no-access text and reads nothing. */
  access: boolean
  /** D12: `connections:write`, on a page that may be read. */
  canConnect: boolean
  yours: AccountRowModel[]
  others: AccountRowModel[]
  /** [[CHN861]] 861.3: one row per mailbox with no connected row, whoever owned it. */
  disconnected: AccountRowModel[]
}
export type ConnectionLike = Pick<
  ConnectionRecord,
  | 'id'
  | 'provider'
  | 'account_id'
  | 'created_at'
  | 'disconnected_at'
  | 'owner_id'
  | 'identity_id'
  | 'status'
  | 'last_synced_at'
  | 'last_error_code'
  | 'syncing'
  | 'connector'
>
export type PurgeLike = ConnectionPurgeRecord

/** D10: the sentences for the codes the sync engine writes (`markConnectionStatus`: `invalid_grant`, `owner_not_admitted`). Any other code reads "Last sync failed.". */
const SYNC_ERROR_TEXT: Record<string, string> = {
  invalid_grant: 'Google no longer accepts this connection. Reconnect to resume syncing.',
  owner_not_admitted: 'The person who connected this mailbox is no longer a member of this workspace.',
}
const STATUS: Record<string, AccountRowModel['status']> = {
  active: { text: 'Connected', tone: 'neutral' },
  reauth_required: { text: 'Needs reconnect', tone: 'warning' },
  suspended: { text: 'Suspended', tone: 'warning' },
}
const NO_ADDRESS = 'Gmail account'
const NO_CONNECTOR_ADDRESS = 'Connected account'

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`
/** "just now", "5 minutes ago", "3 hours ago", "2 days ago", then "on 2026-09-01" (a date from 30 days on; text that is not a date is shown as given). A clock ahead of the stamp reads "just now". */
export function relativeTime(iso: string, now: Date): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return `on ${iso}`
  const seconds = Math.floor((now.getTime() - at) / 1000)
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return plural(minutes, 'minute')
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return plural(hours, 'hour')
  const days = Math.floor(hours / 24)
  if (days < 30) return plural(days, 'day')
  return `on ${new Date(at).toISOString().slice(0, 10)}`
}

/** [[CHN1072]] 1072.7, D22: a connector connection's row names its connector and provider; it has no sync of its own to show, and its menu holds Disconnect (and, below, Remove) only. */
function connectorRow(
  c: ConnectionLike & { connector: string },
  address: string | null | undefined,
  own: boolean,
  canWrite: boolean,
): AccountRowModel {
  return {
    id: c.id,
    own,
    title: address || NO_CONNECTOR_ADDRESS,
    meta: [...(own ? [] : ["Another member's mailbox"]), `Connector ${c.connector}`, `Provider ${c.provider}`],
    status: c.status === 'reauth_required' ? { text: 'Needs attention', tone: 'warning' } : statusOf(c.status),
    actions: canWrite ? ['disconnect'] : [],
  }
}

function row(
  c: ConnectionLike,
  address: string | null | undefined,
  own: boolean,
  canWrite: boolean,
  now: Date,
): AccountRowModel {
  if (c.connector) return connectorRow(c as ConnectionLike & { connector: string }, address, own, canWrite)
  const meta: string[] = []
  if (!own) meta.push("Another member's mailbox")
  // [[UI827]] D7: `Syncing…` replaces "Not synced yet", and goes before the last-synced time when there is one.
  if (c.syncing) meta.push('Syncing…')
  if (c.last_synced_at) meta.push(`Last synced ${relativeTime(c.last_synced_at, now)}`)
  else if (!c.syncing) meta.push('Not synced yet')
  if (c.last_error_code)
    meta.push(
      `${(Object.hasOwn(SYNC_ERROR_TEXT, c.last_error_code) ? SYNC_ERROR_TEXT[c.last_error_code] : undefined) ?? 'Last sync failed.'} (${c.last_error_code})`,
    )
  return {
    id: c.id,
    own,
    title: address || NO_ADDRESS,
    meta,
    status: statusOf(c.status),
    actions: rowActions(c.status, own, canWrite),
  }
}

/** The status badge's text and tone for a connection status (an unknown status reads as itself). */
export function statusOf(status: string): AccountRowModel['status'] {
  return (Object.hasOwn(STATUS, status) ? STATUS[status] : undefined) ?? { text: status, tone: 'neutral' }
}

/** [[UI468]] P4. Settings for every `connections:read` holder (the caller of `row` has it); with write: Sync now on active rows (own and others', D9), Reconnect only on the person's own non-active rows (D3: on another member's row it would move ownership to whoever consents), Disconnect on every row (D8). */
function rowActions(status: string, own: boolean, canWrite: boolean): AccountAction[] {
  const actions: AccountAction[] = ['settings']
  if (!canWrite) return actions
  if (status === 'active') actions.push('sync')
  if (own && status !== 'active') actions.push('reconnect')
  actions.push('disconnect')
  return actions
}

export type RowNote = { kind: 'note'; text: string } | { kind: 'reload' }
export const SYNC_REQUESTED = 'Sync requested. New mail appears shortly.'
export const SYNC_NOT_CONFIGURED = 'Gmail is not set up on this instance. An owner sets it up on Connected accounts.'
/** [[UI468]] D9, P5: what a `connections.sync` answer means for its row. `409` means the status changed: read the list again. */
export function syncOutcome(r: { status: number; code?: string; message?: string }): RowNote {
  if (r.status === 202) return { kind: 'note', text: SYNC_REQUESTED }
  if (r.status === 409 || r.status === 404) return { kind: 'reload' }
  if (r.status === 501) return { kind: 'note', text: SYNC_NOT_CONFIGURED }
  if (r.status === 503 && r.message) return { kind: 'note', text: r.message }
  return { kind: 'note', text: `Could not request a sync (${r.code ?? r.status}). Try again.` }
}

/** [[UI468]] D8, P6: a `404` on delete means it is already gone, which is what was asked for. */
export const disconnected = (r: { status: number }): boolean => r.status === 204 || r.status === 404

/** The mailbox ([[CHN857]] D5): every row of one provider account. */
const mailboxOf = (r: { provider: string; account_id: string }) => `${r.provider} ${r.account_id}`
/** Newest by `created_at`, then `id`: the server's order for a mailbox's owner and address (870.10) and for its records. */
const newest = <T extends { created_at: string; id: string }>(rows: readonly T[]): T | undefined =>
  rows.reduce<T | undefined>(
    (best, r) =>
      !best || r.created_at > best.created_at || (r.created_at === best.created_at && r.id > best.id) ? r : best,
    undefined,
  )
const byMailbox = <T extends { provider: string; account_id: string }>(rows: readonly T[]): Map<string, T[]> => {
  const groups = new Map<string, T[]>()
  for (const r of rows) groups.set(mailboxOf(r), [...(groups.get(mailboxOf(r)) ?? []), r])
  return groups
}

/**
 * 861.3: the rows the page lists, per mailbox. A mailbox with a connected row lists its connected rows; one without lists its newest row as
 * disconnected. Told by `disconnected_at`, never by `status`, which keeps the sign-in health and still reads `active` after a disconnect (870.24).
 * `newest` is the mailbox's newest row, connected or not.
 */
export function listedMailboxes<T extends ConnectionLike>(connections: readonly T[]) {
  return [...byMailbox(connections).values()].map((rows) => {
    const last = newest(rows)!
    const live = rows.filter((r) => !r.disconnected_at)
    return { newest: last, live, disconnected: live.length ? null : last }
  })
}

/** [[CORE932]] D12: the line under a job that has a `failure`, the same on the accounts and the erasures pages. */
export const JOB_RETRYING = 'The last attempt failed. Vibase retries automatically.'
export const PURGE_TAKES_LONG = 'This can take a while for a large mailbox. You can leave this page.'
const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
function removedLine(counts: PurgeCounts): string {
  const line = `Deleted ${counted(counts.messages_removed, 'message')}, ${counted(counts.threads_removed, 'thread')} and ${counted(counts.files_removed, 'attachment')}.`
  const kept = counts.messages_detached
  if (!kept) return line
  return `${line} ${counted(kept, 'message')} stayed because another mailbox or a form also has ${kept === 1 ? 'it' : 'them'}.`
}

/**
 * 861.4: what the mailbox's newest purge record says now. Not done: it is being removed. Done after the mailbox's newest row was disconnected:
 * removed. Done before a later reconnect or disconnect: nothing, since the mail captured since can be removed again (859.9).
 */
function purgeStateOf(record: PurgeLike | undefined, disconnectedAt: string | null | undefined) {
  if (!record) return null
  if (record.status !== 'done') return { kind: 'removing' as const, id: record.id, failing: !!record.failure }
  if (disconnectedAt && record.finished_at && Date.parse(record.finished_at) > Date.parse(disconnectedAt))
    return { kind: 'removed' as const, counts: record.counts }
  return null
}

/** A row with its mailbox's purge status (861.6) and the Remove action (861.2) laid over it. */
function withPurge(
  model: AccountRowModel,
  state: ReturnType<typeof purgeStateOf>,
  removable: boolean,
): AccountRowModel {
  if (state?.kind === 'removing')
    return {
      ...model,
      status: { text: 'Removing…', tone: 'warning' },
      meta: [...model.meta, PURGE_TAKES_LONG, ...(state.failing ? [JOB_RETRYING] : [])],
      actions: model.actions.filter((a) => a !== 'purge'),
      pollPurgeId: state.id,
    }
  if (state?.kind === 'removed')
    return {
      ...model,
      status: { text: 'Removed', tone: 'neutral' },
      meta: state.counts ? [...model.meta, removedLine(state.counts)] : model.meta,
      actions: model.actions.filter((a) => a !== 'purge'),
    }
  return removable ? { ...model, actions: [...model.actions, 'purge'] } : model
}

function disconnectedRow(
  c: ConnectionLike,
  address: string | null | undefined,
  own: boolean,
  now: Date,
): AccountRowModel {
  const meta: string[] = own ? [] : ["Another member's mailbox"]
  if (c.disconnected_at) meta.push(`Disconnected ${relativeTime(c.disconnected_at, now)}`)
  return {
    id: c.id,
    own,
    title: address || NO_ADDRESS,
    meta,
    status: { text: 'Disconnected', tone: 'neutral' },
    actions: [],
  }
}

/** `connections` holds connected and disconnected rows alike. `addresses` is keyed by connection id (a failed or refused read is a `null`, a read that never ran is absent). */
export function buildAccountsView(input: {
  scopes: readonly string[]
  userId: string
  /** `me.get`'s role: a workspace `owner` may remove anyone's mailbox. */
  workspaceRole: string
  connections: readonly ConnectionLike[]
  purges: readonly PurgeLike[]
  addresses: Readonly<Record<string, string | null>>
  now: Date
}): AccountsView {
  const access = input.scopes.includes('connections:read')
  const canWrite = access && input.scopes.includes('connections:write')
  if (!access) return { access, canConnect: false, yours: [], others: [], disconnected: [] }
  const purges = byMailbox(input.purges)
  const yours: AccountRowModel[] = []
  const others: AccountRowModel[] = []
  const disconnected: AccountRowModel[] = []
  for (const mailbox of listedMailboxes(input.connections)) {
    const state = purgeStateOf(newest(purges.get(mailboxOf(mailbox.newest)) ?? []), mailbox.newest.disconnected_at)
    // 861.2, the server's rule (870.10): the owner of the mailbox is its newest row's, and only a read address can be typed.
    const mayRemove = canWrite && (mailbox.newest.owner_id === input.userId || input.workspaceRole === 'owner')
    const lay = (c: ConnectionLike, model: AccountRowModel) =>
      withPurge(model, state, mayRemove && !!input.addresses[c.id])
    for (const c of mailbox.live) {
      const own = c.owner_id === input.userId
      ;(own ? yours : others).push(lay(c, row(c, input.addresses[c.id], own, canWrite, input.now)))
    }
    const gone = mailbox.disconnected
    if (gone)
      disconnected.push(
        lay(gone, disconnectedRow(gone, input.addresses[gone.id], gone.owner_id === input.userId, input.now)),
      )
  }
  const sorted = (rows: AccountRowModel[]) =>
    rows.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
  return {
    access,
    canConnect: canWrite,
    yours: sorted(yours),
    others: sorted(others),
    disconnected: sorted(disconnected),
  }
}

/** [[CHN857]] D22: the dialog's body. */
export const PURGE_BODY =
  'This disconnects the mailbox if it is connected, then deletes from Vibase the mail only this mailbox brought: its messages, threads, attachments and their history. Contacts, notes, deals, tasks and mail another mailbox also has stay. This cannot be undone.'

/** Lower-cases A to Z only, as the server does. */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())
/** 861.5: the server's rule (870.3), ASCII case ignored and nothing trimmed. */
export const confirmsAddress = (typed: string, address: string): boolean => asciiLower(typed) === asciiLower(address)

export const PURGE_UNREACHABLE = 'Could not reach Vibase. Check your connection and try again.'
const PURGE_REFUSED: Record<string, string> = {
  confirmation_mismatch: "That is not this mailbox's address. Type it exactly as shown.",
  not_connection_owner: "Only the mailbox's owner or a workspace owner can remove this mailbox.",
  session_required: 'Removing a mailbox needs your own sign-in in this browser. Sign out, sign in again and retry.',
  user_required: 'Only a person can remove a mailbox, not an agent.',
  not_found: 'Vibase no longer has this mailbox. Reload the page to see the current list.',
}
/** The words for a `connections.purge` answer that is not `202`, naming the refusal. */
export function purgeRefusal(r: { status: number; code?: string; noToken?: true }, address: string): string {
  if (r.noToken) return 'Your sign-in has ended. Sign in again, then retry.'
  const code = r.status === 404 ? 'not_found' : r.code
  const words = code && Object.hasOwn(PURGE_REFUSED, code) ? PURGE_REFUSED[code] : undefined
  return words ? `${words} (${code})` : `Could not remove ${address} (${code ?? r.status}). Try again.`
}
