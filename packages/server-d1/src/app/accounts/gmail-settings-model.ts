// [[CHN737]] D14, [[CHN749]] P2-P4: the owner's Gmail panel logic as pure functions: which of the four states a `GET` view is, the fields it fills, the `PUT` body, and the confirmation's texts. No DOM, no network.
import type { GmailSaveBody, GmailSettingsView } from '../session/types.js'

export type GmailPanelState = 'deployment' | 'keys-missing' | 'setup' | 'configured'
export type GmailPlainSetting = keyof GmailSaveBody['settings']
export type GmailFields = Record<GmailPlainSetting, string>

export const PUSH_SETTINGS = ['topic_name', 'push_subscription', 'push_service_account'] as const

/** P2, in this order: the deployment's variables win over everything, missing instance keys included. */
export function panelState(view: GmailSettingsView): GmailPanelState {
  if (view.source === 'deployment') return 'deployment'
  if (!view.instance.ready) return 'keys-missing'
  return view.updated_at === null ? 'setup' : 'configured'
}

/** A secret that is stored settings' to use and cannot be: the form asks for it again and so does the channel's row. */
export const secretUnusable = (view: GmailSettingsView): boolean => !view.secrets.client_secret.usable

export const fieldsFromView = ({ settings }: GmailSettingsView): GmailFields => ({
  client_id: settings.client_id ?? '',
  topic_name: settings.topic_name ?? '',
  push_subscription: settings.push_subscription ?? '',
  push_service_account: settings.push_service_account ?? '',
})

const orNull = (value: string): string | null => (value.trim() === '' ? null : value)

/** P3: all four plain settings every time, a blank one as `null` (D9 clears what is left out); `secret` only when there is one to send (`''` when the field is closed or empty). */
export const saveBody = (fields: GmailFields, secret: string): GmailSaveBody => ({
  settings: {
    client_id: orNull(fields.client_id),
    topic_name: orNull(fields.topic_name),
    push_subscription: orNull(fields.push_subscription),
    push_service_account: orNull(fields.push_service_account),
  },
  ...(secret.trim() === '' ? {} : { secrets: { client_secret: secret } }),
})

/** P4: another client ID than the stored one. A blank one is not a change: the server refuses it as required. */
export function clientChanged(view: GmailSettingsView, clientId: string): boolean {
  const next = clientId.trim()
  return view.settings.client_id !== null && next !== '' && next !== view.settings.client_id
}

export type ConfirmKind = 'client' | 'remove'
const mailboxes = (n: number) => `${n} connected mailbox${n === 1 ? '' : 'es'}`

/** P4, 749.1: only a client change says each mailbox must reconnect; a removal says they stop and resume. */
export function confirmTexts(kind: ConfirmKind, count: number) {
  if (kind === 'client')
    return {
      title: 'Change the Google client?',
      description: `${mailboxes(count)} signed in through the current client. Each mailbox must reconnect after this change.`,
      confirmLabel: 'Change client',
    }
  return {
    title: 'Remove Gmail?',
    description:
      count === 0
        ? 'No mailbox is connected. Gmail stays off until it is set up again.'
        : `${mailboxes(count)} will stop syncing and resume when the same Google client is set again.`,
    confirmLabel: 'Remove',
  }
}
