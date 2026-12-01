import { z } from 'zod'
import { CHANNELS, MESSAGE_KINDS } from '../vocabularies.js'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'

/** The SDK `Author` in snake case without `is_me` ([[CORE25]]): for mail `user_id` is the address as written. */
const author = z.object({ user_id: z.string(), user_name: z.string(), full_name: z.string(), is_bot: z.boolean() })

/** An attachment as the message embeds it (D50): metadata only. `storage_key`, `fetch_metadata` and `fetch_error` stay in the database. */
const attachment = z.object({
  id: z.uuid(),
  position: z.number().int(),
  type: z.enum(['image', 'file', 'video', 'audio']),
  name: z.string().nullable(),
  mime_type: z.string().nullable(),
  size_bytes: z.number().int().nullable(),
  inline: z.boolean(),
  content_id: z.string().nullable(),
  fetch_status: z.enum(['stored', 'pending', 'failed', 'skipped']),
  file_id: z.uuid().nullable(),
})

/**
 * Read-only ([[CORE25]] D26), read at `messages:read_metadata`; `preview` and `attachments` need `messages:read` ([[API514]] D5). `content_key` is not in the record (the content operation is cycle
 * [[CORE58]]'s), and attachments are embedded ordered by position, `[]` when there are none.
 */
export const messages = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      surface: 'api',
      name: 'messages',
      eventName: 'message',
      table: 'messages',
      scopeResource: 'messages',
      readAction: 'read_metadata',
      operations: ['list', 'get'],
      record: z.object({
        id: z.uuid(),
        thread_id: z.uuid(),
        channel: z.enum(CHANNELS),
        kind: z.enum(MESSAGE_KINDS),
        external_id: z.string(),
        in_reply_to: z.string().nullable(),
        author,
        occurred_at: z.string(),
        preview: z
          .string()
          .optional()
          .describe('The first 200 characters of the body. Present only with messages:read.'),
        version: z.number().int(),
        retracted_at: z.string().nullable(),
        attachments: z.array(attachment).optional().describe('Attachment metadata. Present only with messages:read.'),
        created_by: z.uuid(),
        created_at: z.string(),
      }),
      content: { fields: ['preview', 'attachments'], requires: { resource: 'messages', action: 'read' } },
      embed: {
        attachments: {
          table: 'message_attachments',
          key: 'message_id',
          columns: [
            'id',
            'position',
            'type',
            'name',
            'mime_type',
            'size_bytes',
            'inline',
            'content_id',
            'fetch_status',
            'file_id',
          ],
          orderBy: ['position'],
        },
      },
      filters: {
        thread_id: { schema: z.uuid(), normalize: (v) => (v as string).toLowerCase() },
        channel: { schema: z.enum(CHANNELS) },
        kind: { schema: z.enum(MESSAGE_KINDS) },
        external_id: { schema: z.string().min(1).max(998) },
        in_reply_to: { schema: z.string().min(1).max(998) },
      },
    }),
    ['occurred_at'],
  ),
)
