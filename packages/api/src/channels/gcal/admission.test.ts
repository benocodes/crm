import { describe, expect, it } from 'vitest'
import { PERSONAL_MAIL_DOMAINS } from '../../connections/capture-filter.js'
import { admissionRefusal, type AdmissionSettings, type IdentityFact } from './admission.js'
import { mapGoogleEvent } from './mapper.js'
import { LEAD, OWNER, TEAMMATE, withRoom } from './test/events.js'

// [[CHN983]] D5: which events are taken. A pure function of the event's participants and visibility, the three settings, the connected address and the
// identities read for the page.
const ALL_ON: AdmissionSettings = {
  capture_private_events: true,
  capture_internal_events: true,
  capture_events_without_contact: true,
}
const ALL_OFF: AdmissionSettings = {
  capture_private_events: false,
  capture_internal_events: false,
  capture_events_without_contact: false,
}
const contact: IdentityFact = { own: false, hasLiveContact: true }
const unattached: IdentityFact = { own: false, hasLiveContact: false }
const own: IdentityFact = { own: true, hasLiveContact: false }

const judge = (
  opts: {
    people?: string[]
    visibility?: string
    settings?: Partial<AdmissionSettings>
    base?: AdmissionSettings
    mailbox?: string
    identities?: Record<string, IdentityFact>
  } = {},
) =>
  admissionRefusal(
    {
      visibility: opts.visibility,
      participants: (opts.people ?? [OWNER, LEAD]).map((address) => ({ address })),
    },
    { ...(opts.base ?? ALL_ON), ...opts.settings },
    opts.mailbox ?? OWNER,
    new Map(Object.entries(opts.identities ?? { [LEAD]: contact })),
  )

describe('each rule alone, the others held permissive', () => {
  it.each(['private', 'confidential'])('visibility %s is refused unless private events are captured', (visibility) => {
    expect(judge({ visibility, settings: { capture_private_events: false } })).toBe('private')
    expect(judge({ visibility })).toBeNull()
  })

  it.each([undefined, 'default', 'public'])('visibility %s is not private', (visibility) => {
    expect(judge({ visibility, settings: { capture_private_events: false } })).toBeNull()
  })

  it.each([
    ['only the owner', [OWNER]],
    ['nobody at all', []],
    ['the owner and a teammate', [OWNER, TEAMMATE]],
  ])('an event with %s is internal-only: refused unless internal events are captured', (_name, people) => {
    expect(judge({ people, settings: { capture_internal_events: false } })).toBe('internal_only')
    expect(judge({ people })).toBeNull()
  })

  it('an event with no external contact is refused unless events without a contact are captured', () => {
    const identities = { [LEAD]: unattached }
    expect(judge({ identities, settings: { capture_events_without_contact: false } })).toBe('no_contact')
    expect(judge({ identities })).toBeNull()
  })

  it('refuses in the order private, internal-only, without contact', () => {
    const all = { base: ALL_OFF, people: [OWNER], visibility: 'private' }
    expect(judge(all)).toBe('private')
    expect(judge({ ...all, settings: { capture_private_events: true } })).toBe('internal_only')
    expect(judge({ ...all, settings: { capture_private_events: true, capture_internal_events: true } })).toBe(
      'no_contact',
    )
  })

  it('takes an ordinary meeting with a contact under the defaults', () => {
    expect(judge({ base: ALL_OFF })).toBeNull()
  })
})

describe('who is internal', () => {
  const internal = (people: string[], over: Parameters<typeof judge>[0] = {}) =>
    judge({ people, settings: { capture_internal_events: false }, ...over }) === 'internal_only'

  it('an own identity on another domain is internal', () => {
    expect(internal([OWNER, 'me@second.test'], { identities: { 'me@second.test': own } })).toBe(true)
    expect(internal([OWNER, 'me@second.test'], { identities: {} })).toBe(false)
  })

  it('an address on the connected domain is internal, identity or not', () => {
    expect(internal([OWNER, TEAMMATE], { identities: {} })).toBe(true)
    expect(internal([OWNER, TEAMMATE], { identities: { [TEAMMATE]: contact } })).toBe(true)
  })

  it('a subdomain or a lookalike of the connected domain is not internal', () => {
    for (const other of ['sam@eu.acme.test', 'sam@notacme.test', 'sam@acme.test.evil.test'])
      expect(internal([OWNER, other]), other).toBe(false)
  })

  it.each(PERSONAL_MAIL_DOMAINS)('%s shared with the owner does not make someone internal', (domain) => {
    expect(internal([`owner@${domain}`, `friend@${domain}`], { mailbox: `owner@${domain}` })).toBe(false)
  })

  it('the owner of a personal-domain mailbox is internal on their own', () => {
    expect(internal(['owner@gmail.com'], { mailbox: 'owner@gmail.com', identities: {} })).toBe(true)
  })

  it('compares the connected address as normalised', () => {
    expect(internal([OWNER, TEAMMATE], { mailbox: ' Owner@ACME.test ' })).toBe(true)
  })
})

describe('what meets the contact rule', () => {
  const without = (identities: Record<string, IdentityFact>, people = [OWNER, LEAD]) =>
    judge({ people, identities, settings: { capture_events_without_contact: false } })

  it('an identity attached to a live contact', () => {
    expect(without({ [LEAD]: contact })).toBeNull()
  })

  it('not an unattached identity, a soft-deleted contact’s, or an address with no identity', () => {
    expect(without({ [LEAD]: unattached })).toBe('no_contact')
    // A soft-deleted contact is read as no live contact.
    expect(without({ [LEAD]: { own: false, hasLiveContact: false } })).toBe('no_contact')
    expect(without({})).toBe('no_contact')
  })

  it('any one external participant is enough', () => {
    expect(without({ [LEAD]: unattached, 'two@prospect.test': contact }, [OWNER, LEAD, 'two@prospect.test'])).toBeNull()
  })

  it('not a contact of an internal participant', () => {
    expect(without({ [TEAMMATE]: contact }, [OWNER, TEAMMATE, LEAD])).toBe('no_contact')
  })
})

describe('rooms', () => {
  it('a room on another domain never makes an event external', () => {
    const mapped = mapGoogleEvent(withRoom, '00000000-0000-7000-8000-0000000000c1')
    if (mapped.kind !== 'event') throw new Error('expected the event')
    expect(admissionRefusal(mapped, { ...ALL_ON, capture_internal_events: false }, OWNER, new Map())).toBe(
      'internal_only',
    )
  })
})
