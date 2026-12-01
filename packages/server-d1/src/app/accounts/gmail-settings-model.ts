// Stub for the red run.
import type { GmailSaveBody, GmailSettingsView } from '../session/types.js'

export type GmailPanelState = 'deployment' | 'keys-missing' | 'setup' | 'configured'
export type GmailFields = Record<keyof GmailSaveBody['settings'], string>
export const panelState = (_view: GmailSettingsView): GmailPanelState => 'setup'
export const fieldsFromView = (_view: GmailSettingsView): GmailFields => ({
  client_id: '',
  topic_name: '',
  push_subscription: '',
  push_service_account: '',
})
export const saveBody = (_fields: GmailFields, _secret: string): GmailSaveBody => ({
  settings: { client_id: null, topic_name: null, push_subscription: null, push_service_account: null },
})
