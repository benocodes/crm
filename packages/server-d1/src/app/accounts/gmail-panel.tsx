// [[CHN737]] D14 ([[CHN749]] P1-P6): the owner's Gmail settings panel on the Connected accounts page, above the mailbox lists. The logic is `gmail-settings-model.ts`; this file reads the view, draws its four states and runs Save and Remove.
// The client secret lives only in its password input and, while a confirmation waits, in this component's memory. Every string from the vault is rendered as text, never markup.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, CommandBlock, ConfirmDialog, Field, SettingsRow, SettingsSection } from '@vibase/ui/components'
import type { Api, ApiResult } from '../session/api.js'
import type { GmailSaveBody, GmailSettingsView } from '../session/types.js'
import {
  clientChanged,
  type ConfirmKind,
  confirmTexts,
  fieldsFromView,
  type GmailFields,
  type GmailPlainSetting,
  panelState,
  PUSH_SETTINGS,
  saveBody,
} from './gmail-settings-model.js'

export type GmailApi = Pick<Api, 'gmailSettings' | 'saveGmailSettings' | 'removeGmailSettings'>

type Load =
  | { kind: 'loading' }
  | { kind: 'error' }
  /** `revision` counts the views shown, so the form starts afresh from each new one. */
  | { kind: 'ready'; view: GmailSettingsView; revision: number }

export interface GmailSettings {
  load: Load
  /** P6: the view in hand says Gmail is configured, from either source. */
  configured: boolean
  /** A write's answer is the new view. */
  replace(view: GmailSettingsView): void
  /** Reads the view again, from "loading". */
  reread(): void
  /** After the mailboxes on the page change: only the view's count is read again, so what is typed stays. */
  recount(): void
}

/** The panel's view, held by the page because Connect Gmail depends on it. With `enabled` false (P1) nothing is ever requested. */
export function useGmailSettings(api: GmailApi, enabled: boolean): GmailSettings {
  const [load, setLoad] = useState<Load>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const revision = useRef(0)
  const replace = useCallback((view: GmailSettingsView) => {
    revision.current += 1
    setLoad({ kind: 'ready', view, revision: revision.current })
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's (and a re-read's) trigger: bumping it re-runs the read
  useEffect(() => {
    if (!enabled) return
    let current = true
    setLoad({ kind: 'loading' })
    void (async () => {
      try {
        const r = await api.gmailSettings()
        if (!current) return
        if (r.status === 200 && r.body) replace(r.body)
        else setLoad({ kind: 'error' })
      } catch {
        if (current) setLoad({ kind: 'error' })
      }
    })()
    return () => {
      current = false
    }
  }, [api, enabled, attempt, replace])

  async function recount(): Promise<void> {
    if (!enabled) return
    try {
      const r = await api.gmailSettings()
      const count = r.status === 200 ? r.body?.connections : undefined
      if (count === undefined) return
      setLoad((l) => (l.kind === 'ready' ? { ...l, view: { ...l.view, connections: count } } : l))
    } catch {
      // The count stays as it was; a write that needs another one is answered `409` with the right number.
    }
  }

  return {
    load,
    configured: load.kind === 'ready' && load.view.status.configured,
    replace,
    reread: () => setAttempt((n) => n + 1),
    recount: () => void recount(),
  }
}

const UNREADABLE = 'The Gmail settings could not be read.'
const SECRET_UNUSABLE = 'The stored secret cannot be used: enter it again.'
const LABELS: Record<GmailPlainSetting | 'client_secret', string> = {
  client_id: 'Client ID',
  client_secret: 'Client secret',
  topic_name: 'Pub/Sub topic',
  push_subscription: 'Push subscription',
  push_service_account: 'Push service account',
}

export function GmailPanel({ api, gmail }: { api: GmailApi; gmail: GmailSettings }) {
  // "Saved" / "Removed" sits here: the form below is replaced by the new view's.
  const [notice, setNotice] = useState<string | null>(null)
  const { load } = gmail
  return (
    <SettingsSection title="Gmail" description="The Google OAuth client this workspace connects mailboxes with.">
      <div className="flex flex-col gap-4">
        {notice ? <Alert variant="success">{notice}</Alert> : null}
        {load.kind === 'loading' ? (
          <p className="text-sm text-muted-foreground">Loading Gmail settings…</p>
        ) : load.kind === 'error' ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="error">{UNREADABLE}</Alert>
            <Button
              variant="secondary"
              onClick={() => {
                setNotice(null)
                gmail.reread()
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <GmailView
            key={load.revision}
            api={api}
            view={load.view}
            onNotice={setNotice}
            onView={gmail.replace}
            onStale={gmail.reread}
          />
        )}
      </div>
    </SettingsSection>
  )
}

interface ViewProps {
  api: GmailApi
  view: GmailSettingsView
  onNotice(text: string | null): void
  onView(view: GmailSettingsView): void
  /** The server says the state is not what this view shows. */
  onStale(): void
}

function GmailView(props: ViewProps) {
  const { view } = props
  switch (panelState(view)) {
    case 'deployment':
      return <ReadOnlyView view={view} />
    case 'keys-missing':
      return (
        <p className="text-sm">
          This instance is missing {view.instance.missing.join(', ')}. Run{' '}
          <code className="break-all">vibase-server upgrade --env &lt;env&gt;</code> to add what is missing, then reload
          this page.
        </p>
      )
    case 'setup':
      return <GmailForm {...props} stored={false} />
    case 'configured':
      return <GmailForm {...props} stored />
  }
}

function Problems({ view }: { view: GmailSettingsView }) {
  if (view.status.problems.length === 0) return null
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-medium">Needs attention</p>
      <ul className="list-disc pl-5 break-words">
        {view.status.problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  )
}

function RedirectUri({ view }: { view: GmailSettingsView }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm">Add this redirect URI to the OAuth client at Google:</p>
      <CommandBlock command={view.redirect_uri} label="redirect URI" />
    </div>
  )
}

function PushEndpoint({ view }: { view: GmailSettingsView }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm">Push endpoint, for the Pub/Sub push subscription:</p>
      <CommandBlock command={view.push_endpoint} label="push endpoint" />
    </div>
  )
}

function ReadOnlyView({ view }: { view: GmailSettingsView }) {
  const fields = fieldsFromView(view)
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        Set by the deployment: these come from the instance's own variables, so they are changed where it is deployed.
      </p>
      <Problems view={view} />
      <dl className="m-0 flex flex-col gap-3">
        {(['client_id', ...PUSH_SETTINGS] as const).map((name) => (
          <ReadOnlyRow key={name} label={LABELS[name]} value={fields[name] || 'not set'} />
        ))}
        <ReadOnlyRow label={LABELS.client_secret} value={view.secrets.client_secret.set ? 'set' : 'not set'} />
      </dl>
      <RedirectUri view={view} />
      <PushEndpoint view={view} />
    </div>
  )
}

function ReadOnlyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-6">
      <dt className="text-sm font-medium text-muted-foreground sm:w-40 sm:shrink-0">{label}</dt>
      <dd className="m-0 text-sm break-all">{value}</dd>
    </div>
  )
}

type Write = { kind: 'save'; body: GmailSaveBody } | { kind: 'remove' }
interface Confirmation {
  /** Which opening of the dialog this is: a second one (the server's `409`) must not be closed by the first. */
  id: number
  write: Write
  count: number
}
const confirmKind = (write: Write): ConfirmKind => (write.kind === 'save' ? 'client' : 'remove')

/** The set-up form (`stored` false) and the configured view's form. */
function GmailForm({ api, view, stored, onNotice, onView, onStale }: ViewProps & { stored: boolean }) {
  const usable = view.secrets.client_secret.usable
  const [fields, setFields] = useState<GmailFields>(() => fieldsFromView(view))
  const [secret, setSecret] = useState('')
  // P2: an unusable stored secret opens its field.
  const [secretOpen, setSecretOpen] = useState(!stored || !usable)
  const [pushOpen, setPushOpen] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [alert, setAlert] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const openings = useRef(0)

  /** P5: every notice, field error and alert clears on the next edit or action. */
  function clear(): void {
    onNotice(null)
    setErrors({})
    setAlert(null)
  }
  function edit(name: GmailPlainSetting, value: string): void {
    clear()
    setFields((f) => ({ ...f, [name]: value }))
  }
  const ask = (write: Write, count: number) => setConfirmation({ id: ++openings.current, write, count })

  function refused(r: ApiResult<GmailSettingsView>, write: Write): void {
    if (r.status === 409 && r.code === 'connections_exist' && r.connections !== undefined) {
      ask(write, r.connections)
      return
    }
    if (r.status === 409 && (r.code === 'set_by_deployment' || r.code === 'instance_keys_missing')) {
      onStale()
      return
    }
    if (r.status === 400 && r.code === 'validation_error' && r.details?.length) {
      const known = r.details.filter((d) => Object.hasOwn(LABELS, d.setting))
      setErrors(Object.fromEntries(known.map((d) => [d.setting, d.message])))
      if (known.some((d) => d.setting === 'client_secret')) setSecretOpen(true)
      if (known.some((d) => (PUSH_SETTINGS as readonly string[]).includes(d.setting))) setPushOpen(true)
      const others = r.details.filter((d) => !known.includes(d))
      if (others.length > 0) setAlert(others.map((d) => d.message).join(' '))
      return
    }
    setAlert(
      r.message ??
        `The settings could not be ${write.kind === 'save' ? 'saved' : 'removed'} (${r.code ?? r.status}). Try again.`,
    )
  }

  /** `confirmed`: the person said yes to a dialog that named mailboxes, the only way `confirm_reconnect` is sent (P4). */
  async function send(write: Write, confirmed: boolean): Promise<void> {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    try {
      const r =
        write.kind === 'save'
          ? await api.saveGmailSettings(confirmed ? { ...write.body, confirm_reconnect: true } : write.body)
          : await api.removeGmailSettings(confirmed)
      if (r.status === 200 && r.body) {
        onNotice(`${write.kind === 'save' ? 'Saved' : 'Removed'}. It takes effect within a minute.`)
        onView(r.body)
      } else refused(r, write)
    } catch {
      setAlert(
        `The settings could not be ${write.kind === 'save' ? 'saved' : 'removed'}. Check your connection and try again.`,
      )
    } finally {
      // P3: emptied after every answer.
      setSecret('')
      inFlight.current = false
      setBusy(false)
    }
  }

  function save(): void {
    if (inFlight.current) return
    clear()
    const write: Write = { kind: 'save', body: saveBody(fields, secretOpen ? secret : '') }
    if (view.connections > 0 && clientChanged(view, fields.client_id)) ask(write, view.connections)
    else void send(write, false)
  }

  const field = (name: GmailPlainSetting) => (
    <Field
      label={LABELS[name]}
      name={name}
      autoComplete="off"
      value={fields[name]}
      onChange={(value) => edit(name, value)}
      {...(errors[name] ? { error: errors[name] } : {})}
    />
  )
  const texts = confirmation ? confirmTexts(confirmKind(confirmation.write), confirmation.count) : null

  return (
    <>
      <form
        className="flex flex-col gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        {stored ? <Problems view={view} /> : <p className="text-sm">Gmail is not set up yet.</p>}
        {field('client_id')}
        {secretOpen ? (
          <div className="flex flex-col items-start gap-2">
            <div className="w-full">
              <Field
                label={LABELS.client_secret}
                name="client_secret"
                type="password"
                // A browser must not offer the person's saved sign-in password here.
                autoComplete="new-password"
                value={secret}
                onChange={(value) => {
                  clear()
                  setSecret(value)
                }}
                {...(stored && !usable ? { hint: SECRET_UNUSABLE } : {})}
                {...(errors.client_secret ? { error: errors.client_secret } : {})}
              />
            </div>
            {stored && usable ? (
              <Button
                variant="link"
                onClick={() => {
                  clear()
                  setSecret('')
                  setSecretOpen(false)
                }}
              >
                Keep current secret
              </Button>
            ) : null}
          </div>
        ) : (
          <SettingsRow label={LABELS.client_secret}>
            <span className="flex items-center gap-3">
              <span>set</span>
              <Button
                variant="secondary"
                onClick={() => {
                  clear()
                  setSecretOpen(true)
                }}
              >
                Replace secret
              </Button>
            </span>
          </SettingsRow>
        )}
        <details open={pushOpen} onToggle={(event) => setPushOpen(event.currentTarget.open)}>
          <summary className="cursor-pointer text-sm font-medium">Push (optional)</summary>
          <div className="flex flex-col gap-4 pt-3">
            <p className="text-sm text-muted-foreground">
              Set all three or none. Without them, mail is read on a schedule.
            </p>
            {PUSH_SETTINGS.map((name) => (
              <div key={name}>{field(name)}</div>
            ))}
          </div>
        </details>
        <RedirectUri view={view} />
        {stored ? <PushEndpoint view={view} /> : null}
        {alert ? <Alert variant="error">{alert}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" busy={busy}>
            Save
          </Button>
          {stored ? (
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                clear()
                ask({ kind: 'remove' }, view.connections)
              }}
            >
              Remove Gmail
            </Button>
          ) : null}
        </div>
      </form>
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
          destructive={confirmation.write.kind === 'remove'}
          onConfirm={() => send(confirmation.write, confirmation.count > 0)}
        />
      ) : null}
    </>
  )
}
