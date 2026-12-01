// Stub for the red run: the check finds nothing.
import type { SqlReader } from './schema-file.js'
import type { InstanceSettings } from './types.js'

export async function findInstalled(
  _readSql: SqlReader | null,
  _record: Pick<InstanceSettings, 'control_d1' | 'schema'> | null,
): Promise<{ owners: number; objects: string[]; fields: string[]; schemaPath?: string } | null> {
  return null
}
