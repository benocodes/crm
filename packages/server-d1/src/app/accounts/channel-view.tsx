// [[UI828]] D1, D6: a channel's setup view at `/app/accounts?channel=<id>`. Gmail's panel (`gmail-panel.tsx`) holds the form and its states.
// Anyone but the owner, and an id outside the catalogue (D2), get a line and the way back, and nothing is requested ([[CHN749]] P1).
// The id comes from the address bar: it is rendered as text, never markup.
import { useEffect } from 'react'
import { SettingsPage } from '@vibase/ui/components'
import { findChannel } from './channels.js'
import { GMAIL_DESCRIPTION, type GmailApi, GmailPanel, useGmailSettings } from './gmail-panel.js'
import { BackLink } from './settings.js'

export function ChannelView({ api, channelId, owner }: { api: GmailApi; channelId: string; owner: boolean }) {
  const channel = findChannel(channelId)
  const shown = owner && channel !== undefined
  const gmail = useGmailSettings(api, shown)
  const label = channel?.label
  useEffect(() => {
    if (label) document.title = `${label} · Connected accounts · Vibase`
  }, [label])

  return (
    <SettingsPage
      title={label ?? 'Connected accounts'}
      {...(shown ? { description: GMAIL_DESCRIPTION } : {})}
      actions={<BackLink />}
    >
      {!owner ? (
        <p className="text-sm">Only the workspace owner sets up channels.</p>
      ) : !channel ? (
        <p className="text-sm break-all">{`There is no channel called ${channelId}.`}</p>
      ) : (
        <GmailPanel api={api} gmail={gmail} />
      )}
    </SettingsPage>
  )
}
