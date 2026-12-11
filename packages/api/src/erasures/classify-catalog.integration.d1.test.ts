import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXTENSIBLE_OBJECTS } from '../custom/extend.js'
import { openErasureKit, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE882]] group 2: the classifier judges records by what points at them, so it is held against the foreign keys the erasure's removals would meet. Every one that targets a
// table D4 or D5 removes rows from is named here with the rule that answers it, and a new one fails until somebody decides.

/** The tables D4 or D5 removes rows from; every `__c` table is one too. */
const REMOVED = [
  'contacts',
  'identities',
  'interaction_participants',
  'associations',
  'blocked_senders',
  'threads',
  'messages',
  'interactions',
  'message_attachments',
  'message_sources',
  'thread_sources',
  'files',
  'notes',
  'tasks',
  'calendar_events',
  'calendar_event_attendees',
  'calendar_event_sources',
]
const removed = (table: string) => REMOVED.includes(table) || table.endsWith('__c')

/** `<table>.<column> -> <target>`, each with the rule that handles it. */
const RULES: Record<string, string> = {
  'identities.contact_id -> contacts': 'D1: the identities of the erased contacts are erased',
  'contacts.merged_into_id -> contacts': 'D1: whatever was merged into an erased contact is erased with it',
  'action_requests.contact_id -> contacts': 'D4: set to null',
  'interaction_participants.identity_id -> identities': 'D4: every participant row naming an erased identity',
  'connections.identity_id -> identities': 'D29: blocks the erasure',
  'messages.thread_id -> threads': 'D5: the whole conversation',
  'interactions.thread_id -> threads': 'D5: the whole conversation',
  'thread_sources.thread_id -> threads': 'D5: the whole conversation',
  'action_requests.thread_id -> threads': 'CHN857 D8: the anchor is set to null',
  'message_attachments.message_id -> messages': 'D5: removed with its message (CHN857 D7)',
  'message_sources.message_id -> messages': 'D5: removed with its message (CHN857 D7)',
  'interactions.message_id -> messages': 'D5: the whole conversation',
  'interactions.thread_id -> messages': 'D5: the whole conversation (the composite key to the message)',
  'message_attachments.file_id -> files': 'D5: removed with its message (CHN857 D7)',
  'interaction_participants.interaction_id -> interactions': 'D5: removed with its interaction',
  'action_requests.interaction_id -> interactions': 'CHN857 D8: the anchor is set to null',
  // [[CORE980]] D18. The rule is ahead of the engine, which gets it in [[CORE982]]; nothing writes these tables before [[CHN981]], which assumes CORE982.
  'calendar_event_attendees.identity_id -> identities':
    'CORE980 D18: every attendee row naming an erased identity (delivered by CORE982)',
  'calendar_event_attendees.event_id -> calendar_events':
    'CORE980 D18: removed with a calendar event erased whole (delivered by CORE982)',
  'calendar_event_sources.event_id -> calendar_events':
    'CORE980 D18: removed with a calendar event erased whole (delivered by CORE982)',
}

/** A reference of a `__c` table or a `__c` column of an extensible built-in: the classifier reads these from the live schema (D27, D28), declared or not. */
const readLive = (table: string, column: string) =>
  table.endsWith('__c') || ((EXTENSIBLE_OBJECTS as readonly string[]).includes(table) && column.endsWith('__c'))

let kit: ErasureKit
beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())

async function inbound() {
  const keys = (await kit.all(
    `select m.name as "table", f."from" as "column", f."table" as target from sqlite_master m join pragma_foreign_key_list(m.name) f
     where m.type = 'table' and substr(m.name, 1, 4) <> '_cf_' and substr(m.name, 1, 7) <> 'sqlite_' and m.name not like '%search%'`,
  )) as unknown as { table: string; column: string; target: string }[]
  return keys.filter((k) => removed(k.target))
}
const unruled = async () =>
  (await inbound())
    .filter((k) => !readLive(k.table, k.column))
    .map((k) => `${k.table}.${k.column} -> ${k.target}`)
    .filter((k) => !(k in RULES))
    .sort()

describe('every foreign key into what an erasure removes', () => {
  it('has a rule', async () => {
    expect(await unruled()).toEqual([])
  })

  it('and every rule has its foreign key', async () => {
    const found = new Set((await inbound()).map((k) => `${k.table}.${k.column} -> ${k.target}`))
    expect(Object.keys(RULES).filter((k) => !found.has(k))).toEqual([])
  })

  it('the live references are seen at all', async () => {
    const live = (await inbound()).filter((k) => readLive(k.table, k.column))
    expect(live.map((k) => `${k.table}.${k.column}`)).toContain('tasks.contact__c')
    expect(live.map((k) => `${k.table}.${k.column}`)).toContain('contracts__c.signer')
  })

  it('a new foreign key with no rule fails: a column on a built-in, and a new table', async () => {
    await kit.all('alter table companies add column primary_contact_id text references contacts (id)')
    await kit.all('create table bookmarks (id text primary key, task_id text references tasks (id))')
    expect(await unruled()).toEqual(['bookmarks.task_id -> tasks', 'companies.primary_contact_id -> contacts'])
  })
})
