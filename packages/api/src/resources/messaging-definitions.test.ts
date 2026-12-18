import { describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { parseInput, scopeResourceOf } from './define.js'
import { files } from './files.js'
import { interactions } from './interactions.js'
import { messages } from './messages.js'
import { tags } from './tags.js'
import { threads } from './threads.js'

const four = [threads, messages, interactions, files]

describe('messaging definitions (CORE25 C1)', () => {
  it('scope resources', () => {
    expect(four.map(scopeResourceOf)).toEqual(['messages', 'messages', 'interactions', 'files'])
  })

  it('declared scopes', () => {
    expect(createVibaseRegistry().declaredScopes()).toEqual([
      'action_requests:read',
      'agents:read',
      'agents:write',
      'associations:read',
      'associations:request_approval',
      'associations:write',
      'audit:read',
      'blocked_senders:read',
      'blocked_senders:write',
      'calendar_events:read',
      'companies:read',
      'companies:request_approval',
      'companies:write',
      'connections:read',
      'connections:write',
      'contacts:read',
      'contacts:request_approval',
      'contacts:write',
      'deals:read',
      'deals:request_approval',
      'deals:write',
      'events:read',
      'files:read',
      'forms:read',
      'forms:write',
      'interactions:read',
      'interactions:write',
      'invitations:read',
      'invitations:write',
      'members:read',
      'members:write',
      'messages:read',
      'messages:read_metadata',
      'messages:request_approval',
      'messages:write',
      'notes:read',
      'notes:request_approval',
      'notes:write',
      'oauth_clients:read',
      'oauth_clients:write',
      'pipelines:read',
      'pipelines:request_approval',
      'pipelines:write',
      'schema:read',
      'tags:read',
      'tags:request_approval',
      'tags:write',
      'tasks:read',
      'tasks:request_approval',
      'tasks:write',
      'webhooks:read',
      'webhooks:write',
    ])
  })

  it('generates exactly the planned routes among the new names; only a logged interaction has an update', () => {
    const ops = createVibaseRegistry().operations()
    const names = ops.map((o) => o.name)
    const fresh = names.filter((n) => /^(threads|messages|interactions|files)\./.test(n)).sort()
    expect(fresh).toEqual(
      [
        'threads.list',
        'threads.get',
        'messages.list',
        'messages.get',
        'messages.content',
        'messages.send',
        'messages.inject',
        'interactions.list',
        'interactions.get',
        'interactions.create',
        'interactions.update',
        'interactions.delete',
        'files.list',
        'files.get',
        'files.content',
      ].sort(),
    )
    expect(ops.filter((o) => fresh.includes(o.name) && o.method === 'patch').map((o) => o.name)).toEqual([
      'interactions.update',
    ])
  })

  it('the content operations (CORE58)', () => {
    const reg = createVibaseRegistry()
    expect(reg.get('files.content')).toMatchObject({
      output: 'binary',
      method: 'get',
      path: '/files/{id}/content',
      scope: { resource: 'files', action: 'read' },
    })
    expect(reg.get('messages.content')).toMatchObject({
      method: 'get',
      path: '/messages/{id}/content',
      scope: { resource: 'messages', action: 'read' },
    })
  })

  it('hidden columns are absent from every record', () => {
    for (const def of four) {
      const keys = Object.keys(def.record.shape)
      expect(keys.length).toBeGreaterThan(0)
      for (const hidden of ['content_key', 'storage_key', 'fetch_metadata', 'fetch_error', 'organization_id'])
        expect(keys, `${def.name} ${hidden}`).not.toContain(hidden)
    }
  })

  it('list query schemas carry the column filters and the custom filters', () => {
    const reg = createVibaseRegistry()
    const keys = (name: string) =>
      Object.keys(
        ((reg.get(name) as { request: { query: { shape: object } } }).request.query as { shape: object }).shape,
      ).sort()
    // CORE201: every filterable column of the record is a filter now, so the old parameters are a subset.
    expect(keys('messages.list')).toEqual(
      expect.arrayContaining([
        'after',
        'limit',
        'sort',
        'order',
        'thread_id',
        'channel',
        'kind',
        'external_id',
        'in_reply_to',
        'occurred_at',
      ]),
    )
    expect(keys('interactions.list')).toEqual(
      expect.arrayContaining([
        'after',
        'limit',
        'sort',
        'order',
        'kind',
        'channel',
        'direction',
        'thread_id',
        'message_id',
        'identity_id',
        'contact_id',
      ]),
    )
  })

  it('a create body is strict (a tag moved here from the link resources, [[CORE805]])', () => {
    expect(() => parseInput(tags.create!, { name: 'a', x: 1 })).toThrow()
    expect(parseInput(tags.create!, { name: 'a' })).toEqual({ name: 'a' })
  })
})
