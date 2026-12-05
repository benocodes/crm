import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { runNextJob } from '../jobs/job-runner.js'
import { r2ObjectStore } from '../objects/store.js'
import { openEngineKit } from '../test/erasure-engine-kit.js'
import { MAILBOX_1, type ErasureKit } from '../test/erasure-kit.js'
import { requests } from '../test/erasure-request-kit.js'
import { fakeR2Bucket } from '../test/objects.js'

// [[CORE898]] group 5: the record `erasures.create` writes (not the kit's) is driven to `done` by the job runner ([[CORE900]]).
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
}, 60_000)
afterAll(() => kit.close())

describe('from the request to done', () => {
  it('the person goes with what is only about them; what the owner kept stays; what the owner marked goes', async () => {
    await kit.reset()
    const contact = await kit.contact('Pat Person')
    const tombstone = await kit.merged(contact, 'Old Pat')
    const identity = await kit.identity('pat@person.test', { contact_id: contact })
    const company = await kit.company('Acme')
    const thread = await kit.mail(['pat@person.test', 'owner@vibase.test'], { source: MAILBOX_1, attachments: 1 })
    // D5: a note linked only to the person.
    const only = await kit.note()
    const onlyLink = await kit.link(['contacts', contact], ['notes', only])
    const kept = await kit.note()
    const keptLink = await kit.link(['contacts', contact], ['notes', kept])
    // Review items: notes also about the company; the owner marks one.
    const reviewed = await kit.note()
    await kit.link(['contacts', contact], ['notes', reviewed])
    await kit.link(['companies', company], ['notes', reviewed])
    const left = await kit.note()
    const leftContactLink = await kit.link(['contacts', contact], ['notes', left])
    const leftCompanyLink = await kit.link(['companies', company], ['notes', left])

    const api = requests(kit)
    const keep = [{ type: 'notes', id: kept }]
    const erase = [{ type: 'notes', id: reviewed }]
    const res = await api.create(await api.asked(contact, { keep, erase }))
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const seq = (await kit.all('select max(seq) as seq from events'))[0]!.seq as number

    const store = r2ObjectStore(fakeR2Bucket())
    let outcome = ''
    for (let i = 0; i < 20 && outcome !== 'done'; i++) {
      const out = await runNextJob({
        binding: kit.e.binding as D1Binding,
        objects: store,
        definitions: kit.definitions,
      })
      outcome = out.outcome
      expect(out, JSON.stringify(out)).toMatchObject({ kind: 'erasure', job_id: res.body.id })
    }
    expect(outcome).toBe('done')

    const ids = async (table: string) => (await kit.all(`select id from "${table}"`)).map((r) => r.id)
    for (const gone of [contact, tombstone]) expect(await ids('contacts')).not.toContain(gone)
    expect(await ids('identities')).not.toContain(identity)
    expect(await ids('threads')).not.toContain(thread.threadId)
    const notes = await ids('notes')
    expect(notes).not.toContain(only)
    expect(notes).not.toContain(reviewed)
    expect(notes).toContain(kept)
    expect(notes).toContain(left)

    const links = await kit.all('select id, deleted_at from associations')
    const live = (id: string) => links.find((l) => l.id === id)?.deleted_at === null
    for (const gone of [onlyLink, keptLink, leftContactLink]) expect(live(gone)).toBe(false)
    expect(live(leftCompanyLink)).toBe(true)
    const after = await kit.all('select type, resource_id, after from events where seq > ? order by seq', seq)
    const unlinked = after.filter((e) => e.type === 'association.deleted').map((e) => e.resource_id)
    for (const link of [onlyLink, keptLink, leftContactLink]) expect(unlinked).toContain(link)
    const updated = after.filter((e) => e.type === 'erasure.updated')
    expect(updated.map((e) => [e.resource_id, JSON.parse(e.after as string).status])).toEqual([[res.body.id, 'done']])
    const record = (await kit.all('select * from erasures where id = ?', res.body.id))[0]!
    expect(record.status).toBe('done')
  })
})
