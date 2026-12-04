// Stub for the red run: the runner does nothing yet.
import type { D1Binding } from '@vibase/storage'
import type { ObjectStore } from '../objects/store.js'

export const PURGE_RUN_MS = 20_000
export const PURGE_DELETE_MARGIN_MS = 15 * 60_000
export const PURGE_LEASE_MS = 20 * 60_000

export type PurgeErrorCode = 'connection_live' | 'not_found' | 'drift' | 'object_store' | 'internal'
export type PurgeRunResult =
  | { outcome: 'idle' | 'held' }
  | { outcome: 'running' | 'done' | 'lease_lost'; purge_id: string }
  | { outcome: 'failed'; purge_id: string; code: PurgeErrorCode }

export interface PurgeRunOptions {
  binding: D1Binding
  objects: ObjectStore
  clock?: () => Date
  newId?: () => string
  timeBudgetMs?: number
  chunkSize?: number
  maxKeys?: number
}

export async function runNextPurge(_options: PurgeRunOptions): Promise<PurgeRunResult> {
  return { outcome: 'idle' }
}
