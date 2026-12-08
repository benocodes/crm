// [[CORE880]] ([[CORE875]] D26) and [[CORE921]] (D26 as amended, 921.38): the preview as the page lays it out, as counts: one line per record type and no
// per-record element, so its length does not grow with the person's data. It draws the view model and reports the two buttons; it reads nothing.
import { Alert, Button, SettingsSection } from '@vibase/ui/components'
import { LEFT_TO_YOU_TEXT, OUT_OF_REACH_TEXT, type PreviewView, STILL_MENTIONED } from './view-model.js'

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

export interface PreviewSectionsProps {
  view: PreviewView
  onPreviewAgain(): void
  onErase(): void
}

export function PreviewSections({ view, onPreviewAgain, onErase }: PreviewSectionsProps) {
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
        <Lines lines={view.erased} />
      </SettingsSection>
      <SettingsSection title="Kept, with them removed">
        <div className="flex flex-col gap-2">
          <p className="text-sm">{STILL_MENTIONED}</p>
          <Lines lines={[...view.kept, ...(view.cleared ? [view.cleared] : [])]} empty="Nothing of theirs is kept." />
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
