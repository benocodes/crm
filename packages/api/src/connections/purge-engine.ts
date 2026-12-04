// [[CHN859]] ([[CHN857]] D5 to D9, D14, D15, D16's recording half): the purge engine's rows. Not implemented yet.
import type { D1Binding } from '@vibase/storage'

/** The most messages (or threads) one chunk takes. */
export const PURGE_CHUNK_SIZE = 25

/** Where the engine stopped: the phase the next chunk would work in, or `rows_done` when no row is left to remove or detach. */
export type PurgePhase = 'messages' | 'threads' | 'rows_done'

export class PurgeRefused extends Error {
  constructor(readonly code: 'not_found' | 'connection_live') {
    super(`purge refused: ${code}`)
    this.name = 'PurgeRefused'
  }
}

export interface PurgeOptions {
  clock?: () => Date
  newId?: () => string
  chunkSize?: number
  /** Stop after this many chunks; absent: run until the rows are done. */
  maxChunks?: number
}

export async function runPurge(
  _binding: D1Binding,
  _purgeId: string,
  _options: PurgeOptions = {},
): Promise<{ phase: PurgePhase }> {
  return { phase: 'rows_done' }
}
