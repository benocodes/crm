// Test-only: the staged shape of a purge chunk ([[CHN857]] D10): stage ids, run the statements, unstage, all in one batch. No production code stages
// anything yet ([[CHN858]]; the engine is #859), so a test that must remove a captured row or scrub an event does it through here.
import type { D1Like, D1PreparedLike } from '../binding.js'

export const SCRUBBED_AT = '2026-12-04T00:00:00.000Z'

/** `statements` between the staging of `ids` and their unstaging, as ONE batch: it all commits or none of it does. */
export async function withStaged(
  d1: D1Like,
  ids: readonly string[],
  statements: readonly D1PreparedLike[],
): Promise<void> {
  await d1.batch([
    ...ids.map((id) => d1.prepare('INSERT INTO purge_staged (id) VALUES (?)').bind(id)),
    ...statements,
    ...ids.map((id) => d1.prepare('DELETE FROM purge_staged WHERE id = ?').bind(id)),
  ])
}

/** D12's scrub of every event about `resourceId` that is not scrubbed yet. */
export async function scrubEvents(d1: D1Like, resourceId: string): Promise<void> {
  await withStaged(
    d1,
    [resourceId],
    [
      d1
        .prepare(
          'UPDATE events SET "before" = NULL, "after" = NULL, scrubbed_at = ? WHERE resource_id = ? AND scrubbed_at IS NULL',
        )
        .bind(SCRUBBED_AT, resourceId),
    ],
  )
}
