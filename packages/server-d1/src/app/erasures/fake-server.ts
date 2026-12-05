// Test support ([[CORE880]]): the erasure page's HTTP calls answered in memory, behind the real `createApi`, with a log of every `METHOD path?query`.
import { createApi } from '../session/api.js'

export const ORIGIN = 'https://w.test'
export const ME = 'user-me'

export interface Answer {
  status: number
  body: unknown
}
export const ok = (body: unknown, status = 200): Answer => ({ status, body })
export const refusal = (status: number, code: string, message: string, extra: object = {}): Answer => ({
  status,
  body: { error: { code, message, ...extra } },
})

export const erasureRecord = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  contact_ids: ['c-ada'],
  identity_ids: ['i-ada'],
  status: 'queued',
  kept: [] as { type: string; id: string }[],
  erased_from_review: [] as { type: string; id: string }[],
  created_by: ME,
  created_at: '2026-12-05T10:00:00.000Z',
  updated_at: '2026-12-05T10:00:00.000Z',
  finished_at: null as string | null,
  ...over,
})

export const previewFixture = (over: Record<string, unknown> = {}) => ({
  person: {
    contact_id: 'c-ada',
    name: 'Ada Vanish',
    contacts: [{ id: 'c-ada', name: 'Ada Vanish' }],
    identities: [
      { id: 'i-ada', kind: 'email', value: 'ada@x.test' },
      { id: 'i-ada-2', kind: 'email', value: 'ada.home@y.test' },
    ],
  },
  team: [{ identity_id: 'i-own', kind: 'email', value: 'me@acme.test' }],
  outside: [
    { identity_id: 'i-q', kind: 'email', value: 'quentin@third.test', contact_id: 'c-q', contact_name: 'Quentin' },
  ],
  erase: [
    { type: 'contacts', items: [{ id: 'c-ada', title: 'Ada Vanish', keepable: false }], truncated: false },
    { type: 'notes', items: [{ id: 'n-1', title: 'Call her back', keepable: true }], truncated: false },
    {
      type: 'threads',
      items: [
        { id: 't-1', title: 'Only us', keepable: true },
        { id: 't-2', title: null, keepable: true },
      ],
      truncated: false,
    },
  ],
  keep_counts: { threads: 3, interactions: 1, action_requests: 2, action_executions: 4 },
  review: [
    {
      type: 'deals',
      items: [{ id: 'd-1', reasons: ['linked'], erasable: false, title: 'Big deal' }],
      truncated: false,
    },
    {
      type: 'messages',
      items: [{ id: 'm-1', reasons: ['participant'], erasable: true, title: 'Re: lunch' }],
      truncated: false,
    },
    {
      type: 'tasks',
      items: [{ id: 'k-1', reasons: ['linked'], erasable: false, title: 'Referenced task' }],
      truncated: false,
    },
  ],
  review_truncated: false,
  counts: {
    erase_contacts: 1,
    erase_notes: 1,
    erase_threads: 2,
    review_deals: 1,
    review_messages: 1,
    review_tasks: 1,
    participants: 5,
    links: 6,
    blocked_senders: 1,
    anchored_requests: 7,
  },
  blockers: { archived_references: [], connections: [] },
  queued_ahead: { purges: 0, erasures: 0 },
  ...over,
})
export type PreviewFixture = ReturnType<typeof previewFixture>

export interface Handlers {
  /** `identities.list` by address: the rows. */
  identities?: (value: string) => Answer
  /** `contacts.list` by name: the whole answer. */
  contacts?: (filter: string) => Answer
  contact?: (id: string) => Answer
  preview?: (contactId: string) => Answer | Promise<Answer>
  create?: (body: any) => Answer | Promise<Answer>
  get?: (id: string) => Answer | Promise<Answer>
  list?: () => Answer | Promise<Answer>
}

export function fakeServer(initial: Handlers = {}) {
  const log: string[] = []
  const bodies: { path: string; body: any }[] = []
  const handlers: Handlers = { ...initial }
  const route = async (method: string, url: URL, body: any): Promise<Answer> => {
    const path = url.pathname
    if (method === 'GET' && path === '/api/v1/identities')
      return (
        handlers.identities?.(url.searchParams.get('value')!) ??
        ok({ data: [{ id: 'i-ada', contact_id: 'c-ada', value: 'ada@x.test' }], next_cursor: null })
      )
    if (method === 'GET' && path === '/api/v1/contacts')
      return (
        handlers.contacts?.(url.searchParams.get('name')!) ??
        ok({ data: [{ id: 'c-ada', name: 'Ada Vanish' }], next_cursor: null })
      )
    if (method === 'GET' && path.startsWith('/api/v1/contacts/'))
      return handlers.contact?.(path.split('/').at(-1)!) ?? ok({ id: 'c-ada', name: 'Ada Vanish' })
    if (method === 'POST' && path === '/api/v1/identities/resolve') return ok({ contact_id: 'c-ada' })
    if (method === 'POST' && path === '/meta/v1/erasures/preview')
      return (await handlers.preview?.(body.contact_id)) ?? ok(previewFixture())
    if (method === 'POST' && path === '/meta/v1/erasures')
      return (await handlers.create?.(body)) ?? ok(erasureRecord('e-1'), 202)
    if (method === 'GET' && path === '/meta/v1/erasures')
      return (await handlers.list?.()) ?? ok({ data: [], next_cursor: null })
    if (method === 'GET' && path.startsWith('/meta/v1/erasures/'))
      return (await handlers.get?.(path.split('/').at(-1)!)) ?? ok(erasureRecord(path.split('/').at(-1)!))
    return refusal(404, 'not_found', `no route ${method} ${path}`)
  }
  const api = createApi({
    origin: ORIGIN,
    getToken: async () => 'token',
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body as string) : undefined
      log.push(`${method} ${url.pathname}${decodeURIComponent(url.search)}`)
      if (body !== undefined) bodies.push({ path: url.pathname, body })
      const answer = await route(method, url, body)
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }) as typeof fetch,
  })
  return {
    api,
    log,
    bodies,
    handlers,
    /** The bodies sent to `erasures.create`. */
    created: () => bodies.filter((b) => b.path === '/meta/v1/erasures').map((b) => b.body),
    calls: (prefix: string) => log.filter((l) => l.startsWith(prefix)),
  }
}
