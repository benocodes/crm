import { z } from 'zod'
import { deleteNoteOperation } from '../identity/cascades.js'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'

export type NoteRecord = {
  id: string
  title: string | null
  content: string
  created_by: string
  created_at: string
  updated_at: string
}

const record = z.object({
  id: z.uuid(),
  title: z.string().nullable(),
  content: z.string(),
  created_by: z.uuid(),
  created_at: z.string(),
  updated_at: z.string(),
})

// [[CORE62]] D17: a Markdown note. The body is stored as written (no trimming); `created_by` is never input.
const fields = {
  title: z.string().trim().min(1).max(500).nullable().optional(),
  content: z.string().min(1).max(100_000),
}
const create = z.strictObject(fields)
const update = create.partial()

export const notes = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'api',
      name: 'notes',
      eventName: 'note',
      table: 'notes',
      associable: true,
      taggable: true, // [[CORE915]] D2: one of the five tables a tag labels ([[CORE129]] D8)
      override: { delete: (env, id) => deleteNoteOperation(env, id as string) },
      record,
      create,
      update,
      filters: { created_by: { schema: z.uuid() } },
    }),
    ['title'],
  ),
)
