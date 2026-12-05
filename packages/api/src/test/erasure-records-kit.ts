// Test-only ([[CORE893]]): the engine's kit with a schema that has every shape chunks (2), (4) and (5) meet: chains of required custom records, a ring,
// references from the `__c` columns of built-ins, and archived columns and an archived table ([[CORE315]] D31).
import { uuidv7 } from '@vibase/storage'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { AT, openErasureKit, type ErasureKit } from './erasure-kit.js'

const contact = { kind: 'reference', target: 'contacts' } as const

export const OBJECTS: Record<string, ObjectDeclaration> = {
  contracts__c: { fields: { title: { kind: 'text' }, signer: { ...contact, required: true } } },
  // Sorts after contracts, so a chain removed in the wrong order meets the foreign key.
  riders__c: {
    fields: { title: { kind: 'text' }, contract: { kind: 'reference', target: 'contracts__c', required: true } },
  },
  // With `tasks.waiver__c` it can form a ring. Its contract sorts before it, so a ring deleted by table name meets the foreign key.
  waivers__c: {
    fields: {
      signer: { ...contact, required: true },
      todo: { kind: 'reference', target: 'tasks', required: true },
      contract: { kind: 'reference', target: 'contracts__c', required: true },
    },
  },
  projects__c: {
    fields: {
      title: { kind: 'text' },
      contact,
      second: contact,
      company: { kind: 'reference', target: 'companies' },
      contract: { kind: 'reference', target: 'contracts__c' },
      parent: { kind: 'reference', target: 'projects__c' },
    },
  },
}
export const EXTEND: ExtendDeclarations = {
  tasks: {
    contact__c: contact,
    company__c: { kind: 'reference', target: 'companies' },
    waiver__c: { kind: 'reference', target: 'waivers__c' },
  },
  // 882.16: required with no default, so its column is nullable.
  companies: { contact__c: contact, sponsor__c: { ...contact, required: true } },
  contacts: { mate__c: contact },
}
const EARLIER = {
  objects: {
    ...OBJECTS,
    projects__c: {
      fields: {
        ...OBJECTS.projects__c!.fields,
        legacy: { kind: 'reference', target: 'companies' },
        legacy_contact: contact,
      },
    },
    old__c: { fields: { todo: { kind: 'reference', target: 'tasks' } } },
  } satisfies Record<string, ObjectDeclaration>,
  extend: {
    ...EXTEND,
    contacts: { ...EXTEND.contacts, legacy_task__c: { kind: 'reference', target: 'tasks' } },
  } satisfies ExtendDeclarations,
}

export const openRecordsKit = () => openErasureKit(OBJECTS, EXTEND, EARLIER)

export const idOf = async (kit: ErasureKit, value: string) =>
  (await kit.all('select id from identities where value = ?', value))[0]!.id as string

/** An event carrying content, as the record's own writes would have left. */
export const seedEvent = (kit: ErasureKit, resource: string, resourceId: string, action = 'created') =>
  kit.all(
    'insert into events (id, created_at, type, resource_type, resource_id, actor_id, "before", "after") values (?, ?, ?, ?, ?, ?, null, ?)',
    uuidv7(),
    AT,
    `${resource}.${action}`,
    resource,
    resourceId,
    kit.e.userId,
    '{"secret":"content"}',
  )

export const eventsOf = (kit: ErasureKit, ids: readonly string[]) =>
  kit.all(
    'select * from events where resource_id in (select value from json_each(?)) order by rowid',
    JSON.stringify(ids),
  )

export const rowsById = (kit: ErasureKit, table: string, ids: readonly string[]) =>
  kit.all(`select * from "${table}" where id in (select value from json_each(?)) order by id`, JSON.stringify(ids))
