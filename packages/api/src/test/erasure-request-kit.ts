// Test-only ([[CORE898]]): `erasures.preview` and `erasures.create` over REST on the classifier's kit, as an owner's session.
import type { D1Binding } from '@vibase/storage'
import type { ExtendDeclarations } from '../custom/extend.js'
import { createApp } from '../rest/app.js'
import { EXTEND, type ErasureKit } from './erasure-kit.js'
import { fakeUserAuthenticator, mintTestUserToken } from './user-auth.js'

export const PREVIEW = 'https://vibase.test/meta/v1/erasures/preview'
export const CREATE = 'https://vibase.test/meta/v1/erasures'

export interface Listed {
  type: string
  items: { id: string; keepable?: boolean; erasable?: boolean }[]
  truncated: boolean
}
export interface PreviewAnswer {
  person: { contact_id: string; identities: { id: string; value: string }[]; contacts: { id: string }[] }
  erase: Listed[]
  review: Listed[]
  counts: Record<string, number>
}
export interface Choice {
  type: string
  id: string
}
export interface CreateBody {
  contact_id: string
  confirm: string
  keep: Choice[]
  erase: Choice[]
  expected_counts: Record<string, number>
}

export function requests(kit: ErasureKit, extend: ExtendDeclarations = EXTEND) {
  const call = async (url: string, body: unknown, binding?: D1Binding) => {
    const app = createApp({
      storage: () => binding ?? (kit.e.binding as D1Binding),
      userAuthenticator: fakeUserAuthenticator(),
      definitions: kit.definitions.definitions,
      extend,
    })
    const res = await app.request(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mintTestUserToken({ userId: kit.e.userId, organizationId: kit.e.organizationId, role: 'owner', scopes: ['contacts:write'] })}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json()) as any }
  }
  const preview = async (contactId: string): Promise<PreviewAnswer> => {
    const res = await call(PREVIEW, { contact_id: contactId })
    if (res.status !== 200) throw new Error(JSON.stringify(res.body))
    return res.body
  }
  const create = (body: unknown, binding?: D1Binding) => call(CREATE, body, binding)
  /** What a page sends right after its preview: the first of the person's addresses and the counts it showed. */
  const asked = async (contactId: string, over: Partial<CreateBody> = {}): Promise<CreateBody> => {
    const seen = await preview(contactId)
    return {
      contact_id: contactId,
      confirm: seen.person.identities[0]?.value ?? contactId,
      keep: [],
      erase: [],
      expected_counts: seen.counts,
      ...over,
    }
  }
  return { preview, create, asked }
}
