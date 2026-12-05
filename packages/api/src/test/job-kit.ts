// Test-only ([[CORE900]]): erasure records beside the purge kit's, and the definitions the runner takes, for the queue's suites.
import { uuidv7 } from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import { defaultBuiltIns } from '../resources/built-ins.js'
import type { Engine, RawRow } from './engines.js'
import { SEEDED_AT, all } from './purge-kit.js'

/** The definitions of a deployment with no custom object and no extension field. */
export const builtInDefinitions = (): ErasureDefinitions => ({ builtIns: defaultBuiltIns(), definitions: [] })

/**
 * A queued erasure of a person the database holds nothing of: the engine finds nothing to remove, so a run takes it straight to `done`. Enough for
 * what the queue decides.
 */
export async function queueErasureRow(e: Engine, over: Record<string, unknown> = {}): Promise<string> {
  const id = (over.id as string | undefined) ?? uuidv7()
  const contact = uuidv7()
  const row = {
    id,
    contact_id: contact,
    contact_ids: JSON.stringify([contact]),
    identity_ids: '[]',
    status: 'queued',
    created_by: e.user2Id,
    created_at: SEEDED_AT,
    updated_at: SEEDED_AT,
    ...over,
  }
  const columns = Object.keys(row)
  await e
    .d1!.prepare(`insert into erasures (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run()
  return id
}

export const erasureRecord = async (e: Engine, id: string): Promise<RawRow> =>
  (await all(e, 'select * from erasures where id = ?', id))[0]!
