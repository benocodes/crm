// Test-only ([[CORE876]]): one D1 with two custom objects and extension references, the rows an erasure classification reads, and the classifier over it. Mail goes through the
// capture program (so threads, interactions, participants and files are what capture writes); everything else is inserted directly.
import { execute, uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { applySchemaFile } from '../custom/apply.js'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { defineCustomObject } from '../custom/resource.js'
import { classifyErasure, type ErasureDefinitions } from '../erasures/classify.js'
import { createBuiltIns } from '../resources/built-ins.js'
import { captureMessage, runCapture, storedAttachment } from './capture-kit.js'
import { LINK, openD1Engine, type Engine, type RawRow } from './engines.js'

export const MAILBOX_1 = '00000000-0000-7000-8000-0000000000c1'
export const MAILBOX_2 = '00000000-0000-7000-8000-0000000000c2'
export const AT = '2026-10-22T08:00:00.000Z'

/** `contracts__c.signer` is required, so it is erased with its signer; every other contact reference is nullable. */
export const OBJECTS: Record<string, ObjectDeclaration> = {
  contracts__c: {
    fields: {
      title: { kind: 'text' },
      signer: { kind: 'reference', target: 'contacts', required: true },
    },
  },
  projects__c: {
    fields: {
      title: { kind: 'text' },
      owner: { kind: 'reference', target: 'principals' },
      contact: { kind: 'reference', target: 'contacts' },
      second: { kind: 'reference', target: 'contacts' },
      company: { kind: 'reference', target: 'companies' },
      contract: { kind: 'reference', target: 'contracts__c' },
      parent: { kind: 'reference', target: 'projects__c' },
    },
  },
}
export const EXTEND: ExtendDeclarations = {
  tasks: {
    contact__c: { kind: 'reference', target: 'contacts' },
    company__c: { kind: 'reference', target: 'companies' },
  },
  companies: { contact__c: { kind: 'reference', target: 'contacts' } },
}

export const definitionsOf = (
  objects: Record<string, ObjectDeclaration> = OBJECTS,
  extend: ExtendDeclarations = EXTEND,
): ErasureDefinitions => ({
  builtIns: createBuiltIns(extend),
  definitions: Object.entries(objects).map(([key, d]) => defineCustomObject(key, d)),
})

export type Ref = readonly [type: string, id: string]

export interface ErasureKit {
  e: Engine
  definitions: ErasureDefinitions
  /** Empties the database (custom rows and extension values first) and seeds the two mailboxes and the owner's own address. */
  reset(): Promise<{ own: string }>
  close(): Promise<void>
  contact(name: string | null, over?: Record<string, unknown>): Promise<string>
  /** A contact merged into `survivor`, as `contacts.merge` leaves it. */
  merged(survivor: string, name: string): Promise<string>
  identity(value: string, over?: Record<string, unknown>): Promise<string>
  company(name: string): Promise<string>
  /** Captures one message with these addresses (first the sender); `reply` joins the thread of an earlier one. */
  mail(
    addresses: readonly string[],
    over?: {
      source?: string
      /** A form's id instead of a connection: the form and its principal must exist. */
      form?: string
      reply?: Mail
      attachments?: number
      subject?: string | null
      kind?: 'reaction'
      names?: boolean
    },
  ): Promise<Mail>
  /** A deal in a pipeline of its own. */
  deal(name: string, over?: Record<string, unknown>): Promise<string>
  tag(name: string): Promise<string>
  /** A logged interaction naming these identities. */
  logged(identityIds: readonly string[], over?: Record<string, unknown>): Promise<string>
  note(over?: Record<string, unknown>): Promise<string>
  task(over?: Record<string, unknown>): Promise<string>
  /** A row of a custom object. */
  custom(table: string, values?: Record<string, unknown>): Promise<string>
  /** An association, stored in canonical order. */
  link(x: Ref, y: Ref, over?: { deleted?: boolean }): Promise<string>
  blocked(value: string, over?: Record<string, unknown>): Promise<string>
  request(over?: Record<string, unknown>): Promise<string>
  execution(over?: Record<string, unknown>): Promise<string>
  classify(contactId: string, binding?: D1Binding): ReturnType<typeof classifyErasure>
  all(sql: string, ...params: unknown[]): Promise<RawRow[]>
  /** Inserts `rows` with one statement per 500, however many columns, so D1's parameter limit is never met. */
  bulk(table: string, rows: Record<string, unknown>[]): Promise<void>
  /** A binding that records each statement it sends in a batch, with the values it binds. */
  recording(): { binding: D1Binding; sent: SentStatement[] }
}

export interface SentStatement {
  sql: string
  values: readonly unknown[]
}

export interface Mail {
  externalId: string
  messageId: string
  threadId: string
  interactionId: string
  fileIds: string[]
}

/** A schema file as it stood before: what is in it and not in the current one is served as archived ([[CORE315]] D31); apply no longer produces that state by removal ([[CORE1042]]), the kit applies the union. */
export interface EarlierFile {
  objects: Record<string, ObjectDeclaration>
  extend: ExtendDeclarations
}

export async function openErasureKit(
  objects: Record<string, ObjectDeclaration> = OBJECTS,
  extend: ExtendDeclarations = EXTEND,
  earlier?: EarlierFile,
): Promise<ErasureKit> {
  const e = await openD1Engine()
  // As an instance reached it before [[CORE1042]]: the earlier file is applied, then the current one. Apply refuses a removal now (it needs `drop`), so the second apply is the current file with the earlier declarations it
  // still names, which removes nothing; the earlier tables and columns stay live and the registry below carries only the current file, so they are archived to every reader.
  const merged: EarlierFile = {
    objects: Object.fromEntries(
      [...new Set([...Object.keys(earlier?.objects ?? {}), ...Object.keys(objects)])].map((k) => [
        k,
        {
          ...earlier?.objects[k],
          ...objects[k],
          fields: { ...earlier?.objects[k]?.fields, ...objects[k]?.fields },
        },
      ]),
    ),
    extend: Object.fromEntries(
      [...new Set([...Object.keys(earlier?.extend ?? {}), ...Object.keys(extend)])].map((k) => [
        k,
        { ...earlier?.extend[k as keyof ExtendDeclarations], ...extend[k as keyof ExtendDeclarations] },
      ]),
    ) as ExtendDeclarations,
  }
  for (const file of [...(earlier ? [earlier] : []), merged]) {
    const applied = await applySchemaFile(e.d1!, file.objects, file.extend)
    if (applied.refused.length > 0) throw new Error(JSON.stringify(applied.refused))
  }
  // Every table and extension column the database has, archived ones too: declare a table after the ones it references.
  const tables = [...new Set([...Object.keys(earlier?.objects ?? {}), ...Object.keys(objects)])]
  const columns = [earlier?.extend ?? {}, extend].flatMap((declared) =>
    Object.entries(declared).flatMap(([table, fields]) => Object.keys(fields!).map((column) => `${table}.${column}`)),
  )
  const definitions = definitionsOf(objects, extend)
  let n = 0
  const all = async (sql: string, ...params: unknown[]) =>
    (
      await e
        .d1!.prepare(sql)
        .bind(...params)
        .all()
    ).results as RawRow[]
  const insert = async (table: string, values: Record<string, unknown>) => {
    const row = { id: uuidv7(), ...values }
    const cols = Object.keys(row)
    await all(
      `insert into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map(() => '?').join(', ')})`,
      ...Object.values(row),
    )
    return row.id as string
  }
  const add = async (table: string, values: Record<string, unknown>) =>
    (await e.insert(table, { id: uuidv7(), ...values })).id as string
  const kit: ErasureKit = {
    e,
    definitions,
    all,
    close: () => e.close(),
    bulk: async (table, rows) => {
      for (let i = 0; i < rows.length; i += 500) {
        const slice = rows.slice(i, i + 500)
        const cols = Object.keys(slice[0]!)
        await all(
          `insert into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) select ${cols
            .map((c) => `json_extract(value, '$.${c}')`)
            .join(', ')} from json_each(?)`,
          JSON.stringify(slice),
        )
      }
    },
    recording: () => {
      const sent: SentStatement[] = []
      const real = e.d1!
      const seen = new WeakMap<object, SentStatement>()
      const d1: D1Like = {
        prepare(query: string) {
          const p = real.prepare(query)
          return {
            bind: (...values: unknown[]) => {
              const bound = p.bind(...values)
              seen.set(bound, { sql: query, values })
              return bound
            },
            run: () => p.run(),
            all: () => p.all(),
            first: () => p.first(),
          } as D1PreparedLike
        },
        batch: (statements: D1PreparedLike[]) => {
          for (const s of statements) sent.push(seen.get(s) ?? { sql: '', values: [] })
          return real.batch(statements)
        },
      }
      const binding = d1Binding(d1, {
        organizationId: e.organizationId,
        authProvider: LINK.authProvider,
        authOrgId: LINK.authOrgId,
      }) as D1Binding
      return { binding, sent }
    },
    reset: async () => {
      for (const at of new Set(columns)) {
        const [table, column] = at.split('.')
        await all(`update "${table}" set "${column}" = null`)
      }
      // Two tables may name each other through nullable references: empty those first, then the required ones allow the reverse order.
      for (const table of tables)
        for (const { c } of await all(
          `select f."from" as c from pragma_foreign_key_list('${table}') f join pragma_table_info('${table}') i on i.name = f."from" where i."notnull" = 0 and f."table" <> 'principals'`,
        ))
          await all(`update "${table}" set "${c as string}" = null`)
      for (const key of [...tables].reverse()) await all(`delete from "${key}"`)
      await e.reset()
      n = 0
      const own = await kit.identity('owner@vibase.test', { own: true })
      return { own }
    },
    contact: (name, over = {}) => add('contacts', { name, ...over }),
    merged: (survivor, name) => kit.contact(name, { deleted_at: AT, merged_into_id: survivor }),
    identity: (value, over = {}) => add('identities', { kind: 'email', value, contact_id: null, own: false, ...over }),
    company: (name) => add('companies', { name }),
    mail: async (addresses, over = {}) => {
      const label = `er-${++n}`
      const message = captureMessage(e.organizationId, {
        external_id: `${label}@erase.test`,
        provider_message_id: `pm-${label}`,
        provider_thread_id: `pt-${label}`,
        in_reply_to: over.reply?.externalId ?? null,
        participants: addresses.map((value, i) => ({
          kind: 'email',
          value,
          role: i === 0 ? 'from' : 'to',
          ...(over.names ? { name: `Name of ${value}` } : {}),
        })),
        attachments: Array.from({ length: over.attachments ?? 0 }, (_, i) => storedAttachment(e.organizationId, i)),
        ...(over.subject !== undefined ? { subject: over.subject } : {}),
        ...(over.kind ? { kind: over.kind, content_key: null } : {}),
      })
      await runCapture(e, {
        source: over.form ? { kind: 'form', id: over.form } : { kind: 'connection', id: over.source ?? MAILBOX_1 },
        channel: 'email',
        messages: [message],
        contact_creation: 'none',
      })
      const [row] = await all(
        'select m.id, m.thread_id, i.id as interaction_id from messages m join interactions i on i.message_id = m.id where m.external_id = ?',
        message.external_id,
      )
      const files = await all('select file_id from message_attachments where message_id = ? order by position', row!.id)
      return {
        externalId: message.external_id,
        messageId: row!.id as string,
        threadId: row!.thread_id as string,
        interactionId: row!.interaction_id as string,
        fileIds: files.map((f) => f.file_id as string),
      }
    },
    deal: async (name, over = {}) => {
      const pipeline = await add('pipelines', { name: `Pipeline ${++n}` })
      const stage = await add('pipeline_stages', { name: 'New', pipeline_id: pipeline, kind: 'open', position: 0 })
      return add('deals', { name, pipeline_id: pipeline, stage_id: stage, ...over })
    },
    tag: (name) => add('tags', { name }),
    logged: async (identityIds, over = {}) => {
      const id = await insert('interactions', {
        kind: 'meeting',
        channel: 'in_person',
        direction: 'inbound',
        origin: 'logged',
        occurred_at: AT,
        summary: 'Lunch',
        created_by: e.userId,
        created_at: AT,
        updated_at: AT,
        ...over,
      })
      for (const identity_id of identityIds)
        await insert('interaction_participants', {
          interaction_id: id,
          identity_id,
          role: 'to',
          created_by: e.userId,
          created_at: AT,
        })
      return id
    },
    note: (over = {}) => add('notes', { title: 'A note', content: 'text', ...over }),
    task: (over = {}) =>
      insert('tasks', { title: 'A task', created_by: e.userId, created_at: AT, updated_at: AT, ...over }),
    custom: (table, values = {}) => insert(table, { created_by: e.userId, created_at: AT, updated_at: AT, ...values }),
    link: (x, y, over = {}) => {
      const [a, b] = x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]) ? [x, y] : [y, x]
      return add('associations', {
        a_type: a[0],
        a_id: a[1],
        b_type: b[0],
        b_id: b[1],
        relation: 'related_to',
        deleted_at: over.deleted ? AT : null,
      })
    },
    blocked: (value, over = {}) => add('blocked_senders', { kind: 'address', value, connection_id: null, ...over }),
    request: (over = {}) =>
      add('action_requests', {
        operation: 'messages.send',
        arguments: {},
        reason: 'follow up',
        evidence: [],
        status: 'pending',
        expires_at: '2027-01-01T00:00:00.000Z',
        ...over,
      }),
    execution: (over = {}) =>
      add('action_executions', {
        authorised_by: e.userId,
        operation: 'messages.send',
        arguments: {},
        resolution: {},
        status: 'queued',
        client_ref: `ref-${++n}`,
        input_hash: 'a'.repeat(64),
        deadline_at: '2027-01-01T00:00:00.000Z',
        next_attempt_at: AT,
        ...over,
      }),
    classify: (contactId, binding) => {
      const on = binding ?? (e.binding as D1Binding)
      const identity = { kind: 'internal', organizationId: on.organizationId } as const
      return classifyErasure(async (program) => (await execute(on, identity, program)).value, contactId, definitions)
    },
  }
  return kit
}

export const sorted = (ids: readonly string[]) => [...ids].sort()
