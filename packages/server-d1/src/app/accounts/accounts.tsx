// [[UI467]] D2, D3, D4, D12 and [[UI468]] D6, D8, D9 ([[UI458]]): the Connected accounts page. The logic is the pure view model (`view-model.ts`) and the connect return (`connect-return.ts`); this file reads the list, draws it and runs Connect Gmail / Reconnect, Sync now and Disconnect.
// [[CHN861]] ([[CHN857]] D22): Disconnected mailboxes, Remove mailbox and mail (`purge-dialog.tsx`) and each purge's status, followed by `use-purge-polling.ts`.
// `?connection=<id>` is a connection's settings view instead of the lists (`settings.tsx`), `?channel=<id>` a channel's setup view (`channel-view.tsx`, [[UI828]] D1).
// An owner also gets the Channels card above the lists (`channels-card.tsx`, [[UI828]] D3).
// Every string from the vault is rendered as text, never markup. Without `connections:read` nothing is read (D12).
import { useEffect, useRef, useState } from 'react'
import {
  Alert,
  Button,
  ResourceList,
  type ResourceRowAction,
  SettingsPage,
  SettingsSection,
  StatusBadge,
} from '@vibase/ui/components'
import type { Api } from '../session/api.js'
import type { ConnectionPurgeRecord, ConnectionRecord } from '../session/types.js'
import { ChannelsCard } from './channels-card.js'
import { ChannelView } from './channel-view.js'
import { describeReturn, takeConnectReturn } from './connect-return.js'
import { DisconnectDialog } from './disconnect-dialog.js'
import { type GmailApi, useGmailSettings } from './gmail-panel.js'
import { ConnectionSettings, type SettingsApi } from './settings.js'
import { PurgeDialog } from './purge-dialog.js'
import { usePurgePolling } from './use-purge-polling.js'
import {
  type AccountRowModel,
  buildAccountsView,
  disconnected,
  listedMailboxes,
  PURGE_UNREACHABLE,
  purgeRefusal,
  type RowNote,
  syncOutcome,
} from './view-model.js'

export type AccountsApi = Pick<
  Api,
  | 'connections'
  | 'disconnectedConnections'
  | 'connectionPurges'
  | 'connectionPurge'
  | 'purgeConnection'
  | 'identityAddress'
  | 'authorizeGmail'
  | 'syncConnection'
> &
  SettingsApi &
  GmailApi

export interface AccountsPageProps {
  api: AccountsApi
  /** `me.get`'s user id: the split of Your accounts / Other members' accounts is by `owner_id === userId`. */
  userId: string
  /** The person's role in the workspace: only an `owner` gets the Channels card and a channel's setup view. */
  workspaceRole: string
  /** The active organisation's scopes (`me.get`). */
  scopes: readonly string[]
  now?: () => Date
  /** The seam for the top-level navigation to Google's consent screen (D3); default `window.location.assign`. */
  navigate?: (url: string) => void
}

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  | {
      kind: 'ready'
      /** Connected and disconnected rows alike; the view model tells them apart. */
      connections: ConnectionRecord[]
      purges: ConnectionPurgeRecord[]
      addresses: Record<string, string | null>
    }

const LIST_UNREADABLE = 'The mailboxes could not be read. Try again.'
// [[UI828]] D8, 830.3: a `501 provider_not_configured` on Connect. The owner meets it only in a race: their button needs a configured view.
const NOT_CONFIGURED = 'Gmail is not set up yet. Ask the workspace owner to set it up.'
const NOT_CONFIGURED_OWNER = 'Gmail is not set up yet. Set it up on the Channels card.'
const SET_UP_ABOVE = 'Set up a channel above to connect an account.'
const CONNECT_FAILED = 'Could not start connecting. Try again.'

/** D6, D12: without `connections:read` nothing is read. [[UI828]] D1: `?connection=<id>`, then `?channel=<id>`, then the lists, chosen once per mount. */
export function AccountsPage(props: AccountsPageProps) {
  const [{ connectionId, channelId }] = useState(() => {
    const query = new URLSearchParams(window.location.search)
    return { connectionId: query.get('connection'), channelId: query.get('channel') }
  })
  if (!props.scopes.includes('connections:read'))
    return (
      <SettingsPage title="Connected accounts">
        <p className="text-sm">You don't have access to connected accounts.</p>
      </SettingsPage>
    )
  if (connectionId !== null)
    return (
      <ConnectionSettings
        api={props.api}
        connectionId={connectionId}
        userId={props.userId}
        scopes={props.scopes}
        {...(props.navigate ? { navigate: props.navigate } : {})}
      />
    )
  if (channelId !== null)
    return <ChannelView api={props.api} channelId={channelId} owner={props.workspaceRole === 'owner'} />
  return <AccountsList {...props} />
}

function AccountsList({
  api,
  userId,
  workspaceRole,
  scopes,
  now = () => new Date(),
  navigate = (url) => window.location.assign(url),
}: AccountsPageProps) {
  // D4: before anything else, read the return from the query and remove it (other parameters kept, no navigation). A lazy initialiser: it runs once per mount, so a reload on the cleaned URL shows nothing.
  const [ret] = useState(() => {
    const taken = takeConnectReturn(window.location.search)
    if (taken.search !== window.location.search)
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + taken.search + window.location.hash,
      )
    return taken.ret
  })
  const access = scopes.includes('connections:read')
  // [[CHN749]] P1: the Gmail settings are the owner's; nobody else's page asks for them.
  const owner = workspaceRole === 'owner'
  const gmail = useGmailSettings(api, owner && access)
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's trigger: bumping it re-runs the read
  useEffect(() => {
    if (!access) return
    let current = true
    setLoad({ kind: 'loading' })
    setNotes({})
    void (async () => {
      try {
        const [live, gone, purges] = await Promise.all([
          api.connections(),
          api.disconnectedConnections(),
          api.connectionPurges(),
        ])
        if (!current) return
        const failed = [live, gone, purges].some((r) => r.status < 200 || r.status >= 300)
        if (failed || !live.body || !gone.body || !purges.body) return setLoad({ kind: 'error' })
        const connections = [...live.body, ...gone.body]
        // P5: one address read per listed row, in parallel; a failed or refused read is a `null` address and does not fail the list.
        const listed = listedMailboxes(connections).flatMap((m) => (m.disconnected ? [m.disconnected] : m.live))
        const entries = await Promise.all(
          listed.map(async (c): Promise<[string, string | null]> => {
            try {
              return [c.id, (await api.identityAddress(c.identity_id)).body]
            } catch {
              return [c.id, null]
            }
          }),
        )
        if (current)
          setLoad({ kind: 'ready', connections, purges: purges.body, addresses: Object.fromEntries(entries) })
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, access, attempt])

  // D3: one flow for Connect Gmail and Reconnect. Busy while waiting; the guard makes a second click (a row action has no disabled state) a no-op.
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const inFlight = useRef(false)
  async function connect(): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setNotice(null)
    let leaving = false
    try {
      const r = await api.authorizeGmail()
      if (r.status === 200 && r.body?.authorize_url) {
        leaving = true // the page is going away: it stays busy
        navigate(r.body.authorize_url)
        return
      }
      setNotice(
        r.status === 501 && r.code === 'provider_not_configured'
          ? owner
            ? NOT_CONFIGURED_OWNER
            : NOT_CONFIGURED
          : `${CONNECT_FAILED} (${r.code ?? r.status})`,
      )
    } catch {
      setNotice(CONNECT_FAILED)
    } finally {
      if (!leaving) {
        inFlight.current = false
        setBusy(false)
      }
    }
  }

  // [[UI468]] D9, P5: a sync outcome sits on its row until the list is read again; the guard makes a second click on a busy row a no-op.
  const [notes, setNotes] = useState<Record<string, Extract<RowNote, { kind: 'note' }>>>({})
  const syncing = useRef(new Set<string>())
  async function sync(id: string): Promise<void> {
    if (syncing.current.has(id)) return
    syncing.current.add(id)
    let outcome: RowNote
    try {
      outcome = syncOutcome(await api.syncConnection(id))
    } catch {
      outcome = { kind: 'note', text: 'Could not request a sync. Try again.' }
    } finally {
      syncing.current.delete(id)
    }
    if (outcome.kind === 'reload') setAttempt((n) => n + 1)
    else setNotes((n) => ({ ...n, [id]: outcome }))
  }

  // D8, P6: Disconnect asks first; success reads the list again and says so on the page.
  const [confirming, setConfirming] = useState<{ row: AccountRowModel } | null>(null)
  const [gone, setGone] = useState<string | null>(null)
  async function disconnect(row: AccountRowModel): Promise<void> {
    const r = await api.deleteConnection(row.id)
    if (!disconnected(r)) throw new Error(`Could not disconnect ${row.title} (${r.code ?? r.status}). Try again.`)
    setGone(`Disconnected ${row.title}.`)
    gmail.recount()
    setAttempt((n) => n + 1)
  }

  // [[CHN857]] D22: Remove mailbox and mail asks first; a `202` disconnects and queues, so the lists are read again.
  const [purging, setPurging] = useState<AccountRowModel | null>(null)
  async function purge(row: AccountRowModel, typed: string): Promise<void> {
    let r: Awaited<ReturnType<AccountsApi['purgeConnection']>>
    try {
      r = await api.purgeConnection(row.id, typed)
    } catch {
      throw new Error(PURGE_UNREACHABLE)
    }
    if (r.status !== 202) throw new Error(purgeRefusal(r, row.title))
    setGone(null)
    gmail.recount()
    setAttempt((n) => n + 1)
  }

  const loaded = load.kind === 'ready' ? load : null
  const view = buildAccountsView({
    scopes,
    userId,
    workspaceRole,
    connections: loaded?.connections ?? [],
    purges: loaded?.purges ?? [],
    addresses: loaded?.addresses ?? {},
    now: now(),
  })
  usePurgePolling(
    api,
    [...view.yours, ...view.others, ...view.disconnected].flatMap((r) => (r.pollPurgeId ? [r.pollPurgeId] : [])),
    (record) =>
      setLoad((l) =>
        l.kind === 'ready' ? { ...l, purges: l.purges.map((p) => (p.id === record.id ? record : p)) } : l,
      ),
  )
  if (!view.access)
    return (
      <SettingsPage title="Connected accounts">
        <p className="text-sm">You don't have access to connected accounts.</p>
      </SettingsPage>
    )

  // [[UI828]] D7, 830.1: Connect sits in Your accounts, once: the list's empty action, or below the list. [[CHN749]] P6: the owner, who sees why,
  // is offered it only once Gmail is configured, and is pointed at the Channels card when the view says it is not; before the view is read, neither (830.2).
  const connectSlot = !view.canConnect ? undefined : !owner || gmail.configured ? (
    <Button busy={busy} onClick={() => void connect()}>
      Connect Gmail
    </Button>
  ) : gmail.load.kind === 'ready' ? (
    <p className="text-sm text-muted-foreground">{SET_UP_ABOVE}</p>
  ) : undefined
  const action = (r: AccountRowModel, a: AccountRowModel['actions'][number]): ResourceRowAction => {
    switch (a) {
      case 'settings':
        return { label: 'Settings', href: `/app/accounts?connection=${encodeURIComponent(r.id)}` }
      case 'sync':
        return { label: 'Sync now', onClick: () => void sync(r.id) }
      case 'reconnect':
        return { label: 'Reconnect', onClick: () => void connect() }
      case 'disconnect':
        return { label: 'Disconnect', destructive: true, onClick: () => setConfirming({ row: r }) }
      case 'purge':
        return { label: 'Remove mailbox and mail', destructive: true, onClick: () => setPurging(r) }
    }
  }
  // #916: a connected account's actions sit in its row's menu; Reconnect, when the row needs it, stays a visible button beside it.
  // A disconnected mailbox keeps its one action, Remove mailbox and mail, as a button: a menu of one would only add a click.
  const rowActions = (
    r: AccountRowModel,
    inMenu: boolean,
  ): { actions: ResourceRowAction[]; menu?: ResourceRowAction[] } =>
    !inMenu
      ? { actions: r.actions.map((a) => action(r, a)) }
      : {
          actions: r.actions.filter((a) => a === 'reconnect').map((a) => action(r, a)),
          menu: r.actions.filter((a) => a !== 'reconnect').map((a) => action(r, a)),
        }
  const items = (rows: AccountRowModel[], inMenu = true) =>
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      meta: r.meta,
      status: (
        <>
          <StatusBadge tone={r.status.tone}>{r.status.text}</StatusBadge>
          {/* P5: the outcome of Sync now, on its row, until the list is read again. */}
          {notes[r.id] ? (
            <span role="status" className="text-xs text-muted-foreground">
              {notes[r.id]?.text}
            </span>
          ) : null}
        </>
      ),
      ...rowActions(r, inMenu),
    }))
  const outcome = ret
    ? describeReturn(ret, ret.kind === 'connected' ? (loaded?.addresses[ret.connectionId] ?? null) : null)
    : null

  return (
    <>
      <SettingsPage
        title="Connected accounts"
        description="The mailboxes connected to this workspace. Their conversations land in your CRM."
        // The page's own loading line would take the owner's Channels card with it: for the owner only the lists wait ([[CHN749]]).
        loading={!owner && load.kind === 'loading'}
        {...(load.kind === 'error' ? { error: LIST_UNREADABLE } : {})}
      >
        <div className="flex flex-col gap-6">
          {outcome ? <Alert variant={outcome.variant}>{outcome.text}</Alert> : null}
          {notice ? <Alert variant="error">{notice}</Alert> : null}
          {gone ? <Alert variant="success">{gone}</Alert> : null}
          {owner ? <ChannelsCard api={api} gmail={gmail} /> : null}
          {load.kind === 'error' ? (
            <div>
              <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            </div>
          ) : load.kind === 'loading' ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : (
            <>
              <SettingsSection title="Your accounts">
                <div className="flex flex-col gap-3">
                  <ResourceList
                    label="Your connected accounts"
                    items={items(view.yours)}
                    emptyText="No account connected yet"
                    {...(connectSlot ? { emptyAction: connectSlot } : {})}
                  />
                  {view.yours.length > 0 && connectSlot ? <div>{connectSlot}</div> : null}
                </div>
              </SettingsSection>
              {view.others.length > 0 ? (
                <SettingsSection title="Other members' accounts">
                  <ResourceList
                    label="Other members' connected accounts"
                    items={items(view.others)}
                    emptyText="No other accounts"
                  />
                </SettingsSection>
              ) : null}
              {view.disconnected.length > 0 ? (
                <SettingsSection title="Disconnected mailboxes">
                  <ResourceList
                    label="Mailboxes no longer connected"
                    items={items(view.disconnected, false)}
                    emptyText="No disconnected mailbox"
                  />
                </SettingsSection>
              ) : null}
            </>
          )}
        </div>
      </SettingsPage>
      {confirming ? (
        <DisconnectDialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null)
          }}
          address={confirming.row.title}
          anotherMembers={!confirming.row.own}
          onConfirm={() => disconnect(confirming.row)}
        />
      ) : null}
      {purging ? (
        <PurgeDialog
          open
          onOpenChange={(open) => {
            if (!open) setPurging(null)
          }}
          address={purging.title}
          onConfirm={(typed) => purge(purging, typed)}
        />
      ) : null}
    </>
  )
}
