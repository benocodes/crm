// [[CORE878]] red stub: the engine's surface with none of its behaviour.
import type { D1Binding } from '@vibase/storage'

export const ERASURE_CHUNK_SIZE = 10
export type ErasurePhase = 'conversations' | 'messages' | 'interactions' | 'rows_done'
export class ErasureRefused extends Error {}
export interface ErasureOptions {
  clock?: () => Date
  newId?: () => string
  chunkSize?: number
  maxChunks?: number
}
export async function runErasure(
  _binding: D1Binding,
  _erasureId: string,
  _options: ErasureOptions = {},
): Promise<{ phase: ErasurePhase }> {
  return { phase: 'rows_done' }
}
