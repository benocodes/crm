import { describe, expect, it } from 'vitest'
import type { Insertable } from 'kysely'
import { COLUMN_KINDS, type StorageDatabase } from './database.js'

// [[CORE810]] D17: `messages.author` is not in the portable type nor in COLUMN_KINDS; the participant name is.
describe('the portable type after D17', () => {
  it('messages has no author column kind and interaction_participants has a name', () => {
    expect(COLUMN_KINDS.messages).not.toHaveProperty('author')
    expect(COLUMN_KINDS.interaction_participants?.name).toBe('text')
  })
  it('an insert naming author does not typecheck (the typecheck is the proof; at run time this only builds the value)', () => {
    const row: Insertable<StorageDatabase['messages']> = {
      id: 'x',
      created_at: '2026-12-02T00:00:00.000Z' as never,
      created_by: 'u',
      thread_id: 't',
      channel: 'email',
      kind: 'message',
      external_id: 'e',
      in_reply_to: null,
      // @ts-expect-error author left the portable type
      author: '{}',
      occurred_at: '2026-12-02T00:00:00.000Z' as never,
      preview: 'p',
      content_key: null,
      content_sha256: null,
      version: 1 as never,
      retracted_at: null as never,
    }
    expect(row.id).toBe('x')
  })
})
