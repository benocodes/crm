// [[CORE880]] ([[CORE875]] D26): the preview as the page lays it out. It draws the view model and reports marks and the two buttons; it reads nothing.
import { Alert, Button, SettingsSection } from '@vibase/ui/components'
import { type GroupView, LEFT_TO_YOU_TEXT, OUT_OF_REACH_TEXT, type PreviewView } from './view-model.js'

const Lines = ({ lines, empty }: { lines: string[]; empty?: string }) =>
  lines.length === 0 ? (
    empty ? (
      <p className="text-sm text-muted-foreground">{empty}</p>
    ) : null
  ) : (
    <ul className="flex flex-col gap-1 text-sm break-words">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  )

function Group({ group, verb, onToggle }: { group: GroupView; verb: 'Keep' | 'Erase'; onToggle(key: string): void }) {
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">{group.label}</h3>
      <ul className="flex flex-col divide-y divide-border rounded-lg border">
        {group.items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm">
            <div className="flex min-w-0 flex-[1_1_12rem] flex-col gap-1">
              <span className="break-words">{item.title}</span>
              {item.reasons.length > 0 ? (
                <span className="text-xs text-muted-foreground">{item.reasons.join(', ')}</span>
              ) : null}
              {item.note ? <span className="text-xs text-muted-foreground">{item.note}</span> : null}
            </div>
            {item.choosable ? (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4"
                  checked={item.marked}
                  aria-label={`${verb}: ${item.title}`}
                  onChange={() => onToggle(item.key)}
                />
                {verb}
              </label>
            ) : null}
          </li>
        ))}
      </ul>
      {group.cut ? <p className="text-sm text-muted-foreground">{group.cut}</p> : null}
    </div>
  )
}

export interface PreviewSectionsProps {
  view: PreviewView
  onToggle(list: 'keep' | 'erase', key: string): void
  onPreviewAgain(): void
  onErase(): void
}

export function PreviewSections({ view, onToggle, onPreviewAgain, onErase }: PreviewSectionsProps) {
  return (
    <>
      <SettingsSection title="The person">
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium break-words">{view.name}</p>
          <Lines lines={view.addresses} empty="They have no address." />
        </div>
      </SettingsSection>
      <SettingsSection title="Counted as your team">
        <Lines lines={view.team} empty="None of your own addresses is in their conversations." />
      </SettingsSection>
      <SettingsSection
        title="Other people in their conversations"
        description="Is one of these a teammate? Mark their address as your own, then preview again."
      >
        <div className="flex flex-col items-start gap-3">
          <Lines lines={view.outside} empty="Nobody else is in their conversations." />
          <Button type="button" variant="secondary" onClick={onPreviewAgain}>
            Preview again
          </Button>
        </div>
      </SettingsSection>
      <SettingsSection title="Will be erased">
        <div className="flex flex-col gap-4">
          {view.erase.map((group) => (
            <Group key={group.type} group={group} verb="Keep" onToggle={(key) => onToggle('keep', key)} />
          ))}
          <Lines lines={view.erasedCounts} />
        </div>
      </SettingsSection>
      <SettingsSection title="Kept">
        <Lines lines={view.keptCounts} />
      </SettingsSection>
      <SettingsSection title="To review" description="These stay unless you mark them.">
        <div className="flex flex-col gap-4">
          {view.review.length === 0 ? <p className="text-sm text-muted-foreground">Nothing to review.</p> : null}
          {view.review.map((group) => (
            <Group key={group.type} group={group} verb="Erase" onToggle={(key) => onToggle('erase', key)} />
          ))}
          {view.reviewCut ? <p className="text-sm text-muted-foreground">{view.reviewCut}</p> : null}
        </div>
      </SettingsSection>
      <SettingsSection title="Before you erase">
        <div className="flex flex-col gap-3 text-sm">
          <p>{LEFT_TO_YOU_TEXT}</p>
          <p className="text-muted-foreground">{OUT_OF_REACH_TEXT}</p>
        </div>
      </SettingsSection>
      {view.blockers.length > 0 ? (
        <SettingsSection title="Cannot erase yet">
          <Lines lines={view.blockers} />
        </SettingsSection>
      ) : null}
      {view.queued ? <Alert>{view.queued}</Alert> : null}
      <div>
        <Button type="button" variant="destructive" disabled={view.blockers.length > 0} onClick={onErase}>
          Erase…
        </Button>
      </div>
    </>
  )
}
