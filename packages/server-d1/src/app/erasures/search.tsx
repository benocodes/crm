// [[CORE880]] ([[CORE875]] D26, 880.2): finding the one contact. Text with `@` is an address (`identities.list`, then the identity's contact), anything else a
// part of a name (`contacts.list`). Both only read: `identities.resolve` would create an identity and a contact, so no path here calls it.
import { useState } from 'react'
import { Alert, Button, Field, ResourceList } from '@vibase/ui/components'
import type { Api, ApiResult } from '../session/api.js'
import type { ContactMatch } from '../session/types.js'
import { refusalText } from './refusal.js'

export type SearchApi = Pick<Api, 'identitiesByAddress' | 'contactsByName' | 'contact'>

type Found = { contacts: ContactMatch[]; more: boolean } | { failed: ApiResult<unknown> }

async function find(api: SearchApi, text: string): Promise<Found> {
  if (!text.includes('@')) {
    const r = await api.contactsByName(text)
    return r.status === 200 && r.body ? { contacts: r.body.data, more: r.body.next_cursor !== null } : { failed: r }
  }
  const identities = await api.identitiesByAddress(text)
  if (identities.status !== 200 || !identities.body) return { failed: identities }
  const contacts: ContactMatch[] = []
  for (const { contact_id } of identities.body) {
    if (!contact_id) continue
    const r = await api.contact(contact_id)
    if (r.status !== 200 || !r.body) return { failed: r }
    contacts.push({ id: r.body.id, name: r.body.name })
  }
  return { contacts, more: false }
}

export function ContactSearch({ api, onChoose }: { api: SearchApi; onChoose(contactId: string): void }) {
  const [text, setText] = useState('')
  const [found, setFound] = useState<Found | 'searching' | 'unreachable' | null>(null)
  async function search(): Promise<void> {
    const asked = text.trim()
    // One search at a time: the busy button is disabled, which also stops Enter.
    if (!asked) return
    setFound('searching')
    let answer: Found | 'unreachable'
    try {
      answer = await find(api, asked)
    } catch {
      answer = 'unreachable'
    }
    setFound(answer)
  }
  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          void search()
        }}
      >
        <div className="w-full max-w-96">
          <Field label="Name or email address" type="search" value={text} onChange={setText} autoComplete="off" />
        </div>
        <Button type="submit" busy={found === 'searching'} disabled={!text.trim()}>
          Search
        </Button>
      </form>
      {found === 'unreachable' ? <Alert variant="error">The search could not be run. Try again.</Alert> : null}
      {typeof found === 'object' && found !== null ? (
        'failed' in found ? (
          <Alert variant="error">{refusalText(found.failed)}</Alert>
        ) : (
          <>
            <ResourceList
              label="Search results"
              emptyText="No contact matches."
              items={found.contacts.map((c) => ({
                id: c.id,
                title: c.name ?? '(no name)',
                actions: [{ label: 'Choose', onClick: () => onChoose(c.id) }],
              }))}
            />
            {found.more ? (
              <p className="text-sm text-muted-foreground">More contacts match: type more of the name.</p>
            ) : null}
          </>
        )
      ) : null}
    </div>
  )
}
