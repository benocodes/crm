// [[UI828]] D3-D5 ([[CHN749]] P4, 749.1): the owner's Channels card on the Connected accounts list: one row per channel that is set up, Add for the rest,
// and Remove, which lives only here. A channel's form is its own view (`channel-view.tsx`).
// Every string from the vault is rendered as text, never markup.
import { useRef, useState } from 'react'
import {
  Alert,
  Button,
  ConfirmDialog,
  ResourceList,
  type ResourceListItem,
  SettingsSection,
  StatusBadge,
} from '@vibase/ui/components'
import type { GmailSettingsView } from '../session/types.js'
import { channelHref, GMAIL_CHANNEL } from './channels.js'
import { type GmailApi, type GmailSettings, KeysMissing, UNREADABLE } from './gmail-panel.js'
import { confirmTexts, panelState, secretUnusable } from './gmail-settings-model.js'

const NONE_YET = 'No channel set up yet.'
const REMOVED = 'Removed. It takes effect within a minute.'
const SECRET_AGAIN = 'Enter the client secret again'

interface Confirmation {
  /** Which opening of the dialog this is: a second one (the server's `409`) must not be closed by the first. */
  id: number
  count: number
}

/** The row of a channel that has one (D3): `setup` and `keys-missing` have none. */
function gmailRow(view: GmailSettingsView, onRemove: () => void): ResourceListItem | null {
  const base = { id: GMAIL_CHANNEL.id, title: GMAIL_CHANNEL.label }
  const href = channelHref(GMAIL_CHANNEL)
  switch (panelState(view)) {
    case 'deployment':
      return {
        ...base,
        status: <StatusBadge tone="neutral">Set by the deployment</StatusBadge>,
        actions: [{ label: 'View', href }],
      }
    case 'configured': {
      const { problems } = view.status
      const attention = problems.length > 0
      return {
        ...base,
        status: (
          <StatusBadge tone={attention ? 'warning' : 'success'}>{attention ? 'Needs attention' : 'Set up'}</StatusBadge>
        ),
        ...(attention ? { meta: [secretUnusable(view) ? SECRET_AGAIN : problems.join(', ')] } : {}),
        actions: [
          { label: 'Edit', href },
          { label: 'Remove', destructive: true, onClick: onRemove },
        ],
      }
    }
    default:
      return null
  }
}

export function ChannelsCard({ api, gmail }: { api: GmailApi; gmail: GmailSettings }) {
  const [adding, setAdding] = useState(false)
  const [removed, setRemoved] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const inFlight = useRef(false)
  const openings = useRef(0)
  const { load } = gmail
  const view = load.kind === 'ready' ? load.view : null
  const state = view ? panelState(view) : null

  /** P5: the notice and the alert clear on the next action. */
  function clear(): void {
    setRemoved(false)
    setAlert(null)
  }
  const ask = (count: number) => setConfirmation({ id: ++openings.current, count })

  /** `confirmed`: the person said yes to a dialog that named mailboxes, the only way `confirm_reconnect` is sent (749.10). */
  async function remove(confirmed: boolean): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const r = await api.removeGmailSettings(confirmed)
      if (r.status === 200 && r.body) {
        gmail.replace(r.body)
        setRemoved(true)
      } else if (r.status === 409 && r.code === 'connections_exist' && r.connections !== undefined) {
        ask(r.connections)
      } else {
        setAlert(r.message ?? `The settings could not be removed (${r.code ?? r.status}). Try again.`)
        // P5: the server says the state is not what the row shows.
        if (r.status === 409 && (r.code === 'set_by_deployment' || r.code === 'instance_keys_missing')) gmail.reread()
      }
    } catch {
      setAlert('The settings could not be removed. Check your connection and try again.')
    } finally {
      inFlight.current = false
    }
  }

  const row = view
    ? gmailRow(view, () => {
        clear()
        ask(view.connections)
      })
    : null
  const rows = row ? [row] : []
  const addable = state === 'setup' ? [GMAIL_CHANNEL] : []
  const texts = confirmation ? confirmTexts('remove', confirmation.count) : null

  return (
    <SettingsSection title="Channels" description="Where this workspace's conversations come from.">
      <div className="flex flex-col gap-4">
        {removed ? <Alert variant="success">{REMOVED}</Alert> : null}
        {alert ? <Alert variant="error">{alert}</Alert> : null}
        {load.kind === 'loading' ? (
          <p className="text-sm text-muted-foreground">Loading channels…</p>
        ) : load.kind === 'error' ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="error">{UNREADABLE}</Alert>
            <Button
              variant="secondary"
              onClick={() => {
                clear()
                gmail.reread()
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <>
            {state === 'keys-missing' && view ? (
              <Alert variant="error">
                <KeysMissing view={view} />
              </Alert>
            ) : null}
            {rows.length > 0 || state !== 'keys-missing' ? (
              <ResourceList label="Channels" items={rows} emptyText={NONE_YET} />
            ) : null}
            {addable.length > 0 ? (
              <div className="flex flex-col items-start gap-3">
                <Button
                  variant="secondary"
                  onClick={() => {
                    clear()
                    setAdding((open) => !open)
                  }}
                >
                  Add
                </Button>
                {adding ? (
                  <div className="w-full">
                    <ResourceList
                      label="Channels you can add"
                      items={addable.map((c) => ({
                        id: c.id,
                        title: c.label,
                        actions: [{ label: 'Set up', href: channelHref(c) }],
                      }))}
                      emptyText=""
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
      {confirmation && texts ? (
        <ConfirmDialog
          key={confirmation.id}
          open
          onOpenChange={(open) => {
            if (!open) setConfirmation((c) => (c?.id === confirmation.id ? null : c))
          }}
          title={texts.title}
          description={texts.description}
          cancelLabel="Cancel"
          confirmLabel={texts.confirmLabel}
          destructive
          onConfirm={() => remove(confirmation.count > 0)}
        />
      ) : null}
    </SettingsSection>
  )
}
