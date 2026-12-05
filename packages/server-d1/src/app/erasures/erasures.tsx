// [[CORE880]] ([[CORE875]] D26, D30): the erasure page, for a workspace owner. Search, the preview with its marks, the typed confirmation, the queued record
// followed to done, and past erasures. The shaping is the pure view model (`view-model.ts`). The request it sends is irreversible, so it is sent only from the
// dialog's Erase: no retry, effect or poll ever sends it. Anyone else gets one line and no request is made (880.3).
// Every string from the vault is rendered as text, never markup.
import { useEffect, useState } from 'react'
import { Alert, Button, ResourceList, SettingsPage, SettingsSection, StatusBadge } from '@vibase/ui/components'
import type { Api, ApiResult } from '../session/api.js'
import type { ErasurePreview, ErasureRecord } from '../session/types.js'
import { useRecordPolling } from '../use-record-polling.js'
import { EraseDialog } from './erase-dialog.js'
import { PreviewSections } from './preview-view.js'
import { refusalText } from './refusal.js'
import { ContactSearch, type SearchApi } from './search.js'
import {
  buildPastRows,
  buildPreviewView,
  keptMarks,
  LEFT_TO_YOU_TEXT,
  type Marks,
  NO_MARKS,
  requestBody,
  STATUS_TEXT,
  upsertRecords,
} from './view-model.js'

export type ErasuresApi = SearchApi & Pick<Api, 'erasurePreview' | 'createErasure' | 'erasure' | 'erasures'>

export interface ErasuresPageProps {
  api: ErasuresApi
  /** `me.get`'s user id: a past erasure is `You` when its `created_by` is it (880.6). */
  userId: string
  /** The person's role in the workspace: only an `owner` gets the page. */
  workspaceRole: string
  formatDate?: (iso: string) => string
}

const CHANGED = 'Their data changed, so nothing was erased. Check the preview and confirm again.'
const NOT_OFFERED =
  'Some of your choices are no longer possible, so nothing was erased. Check the preview and confirm again.'
const GONE = 'That contact no longer exists. Search again.'
const PREVIEW_UNREACHABLE = 'The preview could not be read. The server could not be reached.'
const CREATE_UNREACHABLE = 'The server could not be reached. Check past erasures before trying again.'
/** The refusals whose words say what stands in the way; the dialog stays open on them. */
const BLOCKED = ['contact_merged', 'archived_reference', 'identity_in_use']

const defaultFormat = (iso: string): string => {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? iso : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(at)
}

export function ErasuresPage(props: ErasuresPageProps) {
  if (props.workspaceRole !== 'owner')
    return (
      <SettingsPage title="Erasures">
        <p className="text-sm">Only workspace owners can erase a person</p>
      </SettingsPage>
    )
  return <OwnersPage {...props} />
}

type View =
  | { kind: 'search' }
  | { kind: 'reading'; contactId: string }
  | { kind: 'preview'; contactId: string; preview: ErasurePreview; marks: Marks }
  | { kind: 'record'; id: string }

function OwnersPage({ api, userId, formatDate = defaultFormat }: ErasuresPageProps) {
  const [view, setView] = useState<View>({ kind: 'search' })
  const [notice, setNotice] = useState<string | null>(null)
  /** What went wrong, and the contact whose preview Retry reads again. */
  const [failure, setFailure] = useState<{ message: string; contactId: string; marks: Marks } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [records, setRecords] = useState<ErasureRecord[]>([])
  const [past, setPast] = useState<'loading' | 'error' | 'ready'>('loading')
  const [attempt, setAttempt] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is Retry's trigger: bumping it re-runs the read
  useEffect(() => {
    let current = true
    void (async () => {
      let r: ApiResult<ErasureRecord[]> | null = null
      try {
        r = await api.erasures()
      } catch {
        r = null
      }
      if (!current) return
      const listed = r?.status === 200 ? r.body : null
      if (!listed) return setPast('error')
      setRecords((shown) => upsertRecords(shown, ...listed))
      setPast('ready')
    })()
    return () => {
      current = false
    }
  }, [api, attempt])

  useRecordPolling(
    (id) => api.erasure(id),
    records.filter((r) => r.status !== 'done').map((r) => r.id),
    (record) => setRecords((shown) => upsertRecords(shown, record)),
  )

  /** Reads the preview. `marks` are carried over where it still offers them (880.5); none for a fresh look. */
  async function read(contactId: string, marks: Marks = NO_MARKS, refused: Parameters<typeof keptMarks>[2] = []) {
    setFailure(null)
    setView({ kind: 'reading', contactId })
    let r: ApiResult<ErasurePreview> | null = null
    try {
      r = await api.erasurePreview(contactId)
    } catch {
      r = null
    }
    if (r?.status === 200 && r.body)
      return setView({ kind: 'preview', contactId, preview: r.body, marks: keptMarks(marks, r.body, refused) })
    setView({ kind: 'search' })
    if (r?.status === 404) return setNotice(GONE)
    setFailure({ message: r ? refusalText(r) : PREVIEW_UNREACHABLE, contactId, marks })
  }

  function choose(contactId: string): void {
    setNotice(null)
    void read(contactId)
  }

  /** The one place the erasure is asked for, from the dialog's Erase. */
  async function erase(typed: string): Promise<'mismatch' | undefined> {
    if (view.kind !== 'preview') return
    const { contactId, preview, marks } = view
    setNotice(null)
    let r: ApiResult<ErasureRecord> | null = null
    try {
      r = await api.createErasure(requestBody(preview, marks, typed))
    } catch {
      r = null
    }
    if (r?.status === 202 && r.body) {
      const record = r.body
      setRecords((shown) => upsertRecords(shown, record))
      setView({ kind: 'record', id: record.id })
      return
    }
    if (r?.code === 'confirmation_mismatch') return 'mismatch'
    if (r?.code && BLOCKED.includes(r.code)) throw new Error(refusalText(r))
    if (r?.code === 'preview_changed' && r.preview) {
      setView({ kind: 'preview', contactId, preview: r.preview, marks: keptMarks(marks, r.preview) })
      setNotice(CHANGED)
      return
    }
    if (r?.code === 'invalid_selection') {
      setNotice(NOT_OFFERED)
      void read(contactId, marks, r.entries)
      return
    }
    setFailure({ message: r ? refusalText(r) : CREATE_UNREACHABLE, contactId, marks })
  }

  function retry(): void {
    if (!failure) return
    setPast('loading')
    setAttempt((n) => n + 1)
    void read(failure.contactId, failure.marks)
  }

  const shown = view.kind === 'preview' ? buildPreviewView(view.preview, view.marks) : null
  const current = view.kind === 'record' ? records.find((r) => r.id === view.id) : undefined
  const rows = buildPastRows(records, userId, formatDate)

  return (
    <SettingsPage title="Erasures" description="Erase one person's data from this workspace. It cannot be undone.">
      {notice ? <Alert>{notice}</Alert> : null}
      {failure ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="error">{failure.message}</Alert>
          <Button type="button" variant="secondary" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : null}
      {view.kind === 'search' ? <ContactSearch api={api} onChoose={choose} /> : null}
      {view.kind === 'reading' ? (
        <p role="status" className="text-sm text-muted-foreground">
          Reading the preview…
        </p>
      ) : null}
      {view.kind === 'preview' && shown ? (
        <>
          <div>
            <Button
              type="button"
              variant="link"
              onClick={() => {
                setNotice(null)
                setFailure(null)
                setView({ kind: 'search' })
              }}
            >
              Back to search
            </Button>
          </div>
          <PreviewSections
            view={shown}
            onToggle={(list, key) => {
              const next = new Set(view.marks[list])
              if (!next.delete(key)) next.add(key)
              setView({ ...view, marks: { ...view.marks, [list]: next } })
            }}
            onPreviewAgain={() => {
              setNotice(null)
              void read(view.contactId)
            }}
            onErase={() => {
              setFailure(null)
              setConfirming(true)
            }}
          />
          <EraseDialog open={confirming} onOpenChange={setConfirming} values={shown.confirmValues} onConfirm={erase} />
        </>
      ) : null}
      {current ? (
        <SettingsSection title="Erasure">
          <div className="flex flex-col items-start gap-3 text-sm" aria-live="polite">
            <StatusBadge tone={current.status === 'done' ? 'success' : 'neutral'}>
              {STATUS_TEXT[current.status]}
            </StatusBadge>
            {current.status === 'done' ? (
              <p>{LEFT_TO_YOU_TEXT}</p>
            ) : (
              <p>
                Their contact and addresses are already gone from every list. The rest is removed in the background; you
                can leave this page.
              </p>
            )}
            <Button type="button" variant="secondary" onClick={() => setView({ kind: 'search' })}>
              Erase another person
            </Button>
          </div>
        </SettingsSection>
      ) : null}
      <SettingsSection title="Past erasures">
        {past === 'error' ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm">Past erasures could not be read.</p>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setPast('loading')
                setAttempt((n) => n + 1)
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {past !== 'error' || rows.length > 0 ? (
          <ResourceList
            label="Past erasures"
            loading={past === 'loading' && rows.length === 0}
            loadingText="Loading…"
            emptyText="No erasures yet."
            items={rows.map((row) => ({
              id: row.id,
              title: row.date,
              status: <StatusBadge tone={row.status === 'Done' ? 'success' : 'neutral'}>{row.status}</StatusBadge>,
              meta: [`${row.by} · ${row.kept} kept`],
            }))}
          />
        ) : null}
      </SettingsSection>
    </SettingsPage>
  )
}
