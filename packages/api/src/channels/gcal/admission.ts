// [[CHN983]] D5: which events a connection takes. Pure. The rules decide admission only: the capture syncs an event it already took whatever they say (D6).
import { PERSONAL_MAIL_DOMAINS } from '../../connections/capture-filter.js'

export interface AdmissionSettings {
  capture_private_events: boolean
  capture_internal_events: boolean
  capture_events_without_contact: boolean
}

/** What the page read of the live identity holding an address; an address with no entry has none. */
export interface IdentityFact {
  own: boolean
  /** Attached to a contact that is not deleted. */
  hasLiveContact: boolean
}

export type AdmissionRefusal = 'private' | 'internal_only' | 'no_contact'

const personal = new Set(PERSONAL_MAIL_DOMAINS)
const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1)

/**
 * The first rule that refuses the event, or null to take it: private, then internal-only, then without a contact. `participants` are the people on the
 * event by normalised address, rooms already left out; `mailbox` is the connected address.
 */
export function admissionRefusal(
  event: { visibility?: string; participants: readonly { address: string }[] },
  settings: AdmissionSettings,
  mailbox: string,
  identities: ReadonlyMap<string, IdentityFact>,
): AdmissionRefusal | null {
  if (!settings.capture_private_events && (event.visibility === 'private' || event.visibility === 'confidential'))
    return 'private'
  const connected = mailbox.trim().toLowerCase()
  const team = personal.has(domainOf(connected)) ? null : domainOf(connected)
  const internal = (address: string) =>
    address === connected || identities.get(address)?.own === true || domainOf(address) === team
  const outside = event.participants.filter((p) => !internal(p.address))
  if (!settings.capture_internal_events && outside.length === 0) return 'internal_only'
  if (!settings.capture_events_without_contact && !outside.some((p) => identities.get(p.address)?.hasLiveContact))
    return 'no_contact'
  return null
}
