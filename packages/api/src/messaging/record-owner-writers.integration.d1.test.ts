import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { apiKeyStore, openControlDb } from '@vibase/storage-d1'
import { clearD1 } from '@vibase/storage-d1/test'
import { seedDeployment } from '@vibase/storage-d1/test/seed'
import { bootstrap } from '../bootstrap.js'
import { captureFormSubmission } from '../forms/submission.js'
import type { FormIngress } from '../forms/ingress-read.js'
import { memoryObjectStore } from '../objects/store.js'
import { captureMessage, runCapture } from '../test/capture-kit.js'
import { openD1Engine, SEED_AT, type Engine } from '../test/engines.js'
import { nodeStreams } from '../test/streams.js'

// [[CORE773]] D5 ([[CORE775]]): an owner is null unless a caller sets one: capture, form ingress and bootstrap set none.
const NOW = '2026-11-18T09:00:00.000Z'
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
})
const owners = async (table: 'contacts' | 'companies') => (await e.rows(table)).map((r) => r.owner_id)

describe('system writers set no owner (CORE773 D5)', () => {
  it('a captured message creates its contacts with owner_id null, in the row and the event', async () => {
    await e.insert('identities', { kind: 'email', value: 'owner@vibase.test', contact_id: null, own: true })
    await runCapture(e, {
      source: { kind: 'connection', id: uuidv7() },
      channel: 'email',
      messages: [captureMessage(e.organizationId)],
    })
    expect(await owners('contacts')).toEqual([null])
    expect(await owners('companies')).toEqual([])
    const created = (await e.events()).filter((x) => x.type === 'contact.created')
    expect(created.map((x) => x.after.owner_id)).toEqual([null])
  })

  it('a form submission creates its contact with owner_id null, in the row and the event', async () => {
    const formId = uuidv7()
    await e.insert('principals', { id: formId, kind: 'agent', created_at: SEED_AT })
    await e.insert('agents', { id: formId, name: 'Form agent', scopes: [] })
    const form: FormIngress = {
      form_id: formId,
      organization_id: e.organizationId,
      name: 'Website',
      enabled: true,
      allowed_origins: ['https://site.test'],
      email_field: 'email',
      phone_field: 'phone',
      name_field: 'name',
      consent_text: null,
      challenge: 'turnstile',
      tag_ids: [],
    }
    await e.insert('forms', {
      id: formId,
      name: form.name,
      public_id: `frm_${'a'.repeat(26)}`,
      enabled: true,
      email_field: 'email',
      phone_field: 'phone',
      name_field: 'name',
      consent_text: null,
    })
    await captureFormSubmission(
      {
        binding: e.binding,
        organizationId: e.organizationId,
        objects: memoryObjectStore(),
        streams: nodeStreams(),
        clock: () => new Date(NOW),
        newId: () => uuidv7(new Date(NOW)),
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      },
      {
        form,
        public_id: 'frm_x',
        fields: [
          { name: 'email', value: 'jane@acme.test' },
          { name: 'name', value: 'Jane' },
        ],
        consent_given: false,
        anonymous_id: null,
        origin: 'https://site.test',
        content_type: 'application/json',
        received_at: NOW,
        submission_id: uuidv7(new Date(NOW)),
      },
    )
    expect(await owners('contacts')).toEqual([null])
    const created = (await e.events()).filter((x) => x.type === 'contact.created')
    expect(created.map((x) => x.after.owner_id)).toEqual([null])
  })

  it('bootstrap creates no contact or company, so no owner', async () => {
    await clearD1(e.d1!)
    await seedDeployment(e.d1!, { organizationId: e.organizationId, externalId: e.authOrgId, organization: false })
    await bootstrap(
      e.binding,
      { organizationName: 'Acme', email: 'owner@acme.test', userName: 'Owner', agentName: 'bot', scopes: [] },
      {
        now: new Date(NOW),
        newId: () => uuidv7(new Date(NOW)),
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
        keyStore: apiKeyStore(openControlDb(e.control!)),
      },
    )
    expect(await e.rows('organizations')).toHaveLength(1)
    expect([await owners('contacts'), await owners('companies')]).toEqual([[], []])
  })
})
