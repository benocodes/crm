import { describe, expect, it } from 'vitest'
import {
  buildAccountsView,
  confirmsAddress,
  PURGE_TAKES_LONG,
  type ConnectionLike,
  type PurgeLike,
} from './view-model.js'

// [[CHN861]] group 1 (D22; 861.2 to 861.4): who sees "Remove mailbox and mail", what Disconnected mailboxes holds, and how a purge record sets a row.
const NOW = new Date('2026-12-04T12:00:00.000Z')
const ME = 'user-me'
const OTHER = 'user-other'
const DISCONNECTED = '2026-12-03T10:00:00.000Z'

const conn = (id: string, over: Partial<ConnectionLike> = {}): ConnectionLike => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  created_at: '2026-12-01T10:00:00.000Z',
  disconnected_at: null,
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const purge = (over: Partial<PurgeLike> = {}): PurgeLike => ({
  id: 'p1',
  provider: 'google',
  account_id: 'sub-c1',
  status: 'queued',
  counts: null,
  created_at: '2026-12-04T09:00:00.000Z',
  finished_at: null,
  ...over,
})
const COUNTS = {
  messages_removed: 4,
  messages_detached: 1,
  threads_removed: 4,
  interactions_removed: 4,
  files_removed: 2,
  objects_deleted: 9,
  events_scrubbed: 18,
  links_removed: 0,
  requests_detached: 0,
}
const done = (finished_at: string, over: Partial<PurgeLike> = {}) =>
  purge({ status: 'done', counts: COUNTS, finished_at, ...over })

function view(
  connections: ConnectionLike[],
  over: {
    role?: string
    scopes?: string[]
    addresses?: Record<string, string | null>
    purges?: PurgeLike[]
  } = {},
) {
  return buildAccountsView({
    scopes: over.scopes ?? ['connections:read', 'connections:write'],
    userId: ME,
    workspaceRole: over.role ?? 'member',
    connections,
    purges: over.purges ?? [],
    addresses: over.addresses ?? Object.fromEntries(connections.map((c) => [c.id, `${c.id}@x.test`])),
    now: NOW,
  })
}
const everyRow = (v: ReturnType<typeof view>) => [...v.yours, ...v.others, ...v.disconnected]

describe('who sees Remove mailbox and mail (861.2)', () => {
  const cases = (['owner', 'member'] as const).flatMap((role) =>
    [true, false].flatMap((own) =>
      [true, false].flatMap((connected) =>
        [true, false].flatMap((write) =>
          [true, false].map((read) => ({
            role,
            own,
            connected,
            write,
            read,
            shown: write && (own || role === 'owner') && read,
          })),
        ),
      ),
    ),
  )
  it.each(cases)(
    'role $role, own $own, connected $connected, write $write, address read $read: shown $shown',
    ({ role, own, connected, write, read, shown }) => {
      const c = conn('c1', { owner_id: own ? ME : OTHER, disconnected_at: connected ? null : DISCONNECTED })
      const v = view([c], {
        role,
        scopes: write ? ['connections:read', 'connections:write'] : ['connections:read'],
        addresses: { c1: read ? 'c1@x.test' : null },
      })
      const rows = everyRow(v)
      expect(rows).toHaveLength(1)
      expect(v.disconnected).toHaveLength(connected ? 0 : 1)
      expect(rows[0]!.actions.includes('purge')).toBe(shown)
      // A disconnected row offers nothing else: the other operations answer 404 on it ([[CHN857]] D4).
      if (!connected) expect(rows[0]!.actions).toEqual(shown ? ['purge'] : [])
    },
  )

  it('a connected row keeps its other actions, with Remove last', () => {
    expect(view([conn('c1')]).yours[0]!.actions).toEqual(['settings', 'sync', 'disconnect', 'purge'])
  })

  it("the mailbox's owner is the newest row's, so an older row of mine gives no action", () => {
    const rows = [
      conn('c1', { account_id: 'sub', disconnected_at: DISCONNECTED }),
      conn('c2', {
        account_id: 'sub',
        owner_id: OTHER,
        created_at: '2026-12-02T10:00:00.000Z',
        disconnected_at: DISCONNECTED,
      }),
    ]
    const v = view(rows)
    expect(v.disconnected.map((r) => r.id)).toEqual(['c2'])
    expect(v.disconnected[0]!.actions).toEqual([])
    expect(view(rows, { role: 'owner' }).disconnected[0]!.actions).toEqual(['purge'])
  })
})

describe('Disconnected mailboxes (861.3)', () => {
  it('two disconnected rows of one account are one row, the newest by created_at then id', () => {
    const base = { account_id: 'sub', disconnected_at: DISCONNECTED }
    const v = view([
      conn('c9', { ...base, created_at: '2026-12-01T10:00:00.000Z' }),
      conn('c1', { ...base, created_at: '2026-12-02T10:00:00.000Z' }),
      conn('c3', { ...base, created_at: '2026-12-02T10:00:00.000Z' }),
    ])
    expect(v.disconnected.map((r) => r.id)).toEqual(['c3'])
    expect(v.yours).toEqual([])
  })

  it('an account with a live row is not listed there; its action sits on the live row', () => {
    const v = view([
      conn('c1', { account_id: 'sub', disconnected_at: DISCONNECTED }),
      conn('c2', { account_id: 'sub', created_at: '2026-12-02T10:00:00.000Z' }),
    ])
    expect(v.disconnected).toEqual([])
    expect(v.yours.map((r) => r.id)).toEqual(['c2'])
    expect(v.yours[0]!.actions).toContain('purge')
  })

  it('different accounts, and the same account id at different providers, are different rows', () => {
    const v = view([
      conn('c1', { account_id: 'sub', disconnected_at: DISCONNECTED }),
      conn('c2', { account_id: 'sub', provider: 'other' as never, disconnected_at: DISCONNECTED }),
      conn('c3', { disconnected_at: DISCONNECTED }),
    ])
    expect(v.disconnected.map((r) => r.id)).toEqual(['c1', 'c2', 'c3'])
  })

  it('870.24: a row with status active and disconnected_at set is disconnected', () => {
    const v = view([conn('c1', { status: 'active', disconnected_at: DISCONNECTED })])
    expect(v.yours).toEqual([])
    expect(v.disconnected).toEqual([
      expect.objectContaining({
        id: 'c1',
        title: 'c1@x.test',
        status: { text: 'Disconnected', tone: 'neutral' },
        meta: ['Disconnected 1 day ago'],
        actions: ['purge'],
      }),
    ])
  })

  it("another member's says so; rows are ordered by address", () => {
    const v = view(
      [conn('c1', { owner_id: OTHER, disconnected_at: DISCONNECTED }), conn('c2', { disconnected_at: DISCONNECTED })],
      { addresses: { c1: 'zed@x.test', c2: 'amy@x.test' } },
    )
    expect(v.disconnected.map((r) => r.title)).toEqual(['amy@x.test', 'zed@x.test'])
    expect(v.disconnected[1]!.meta).toEqual(["Another member's mailbox", 'Disconnected 1 day ago'])
  })
})

describe('the purge record on a row (861.4, 861.6)', () => {
  const gone = conn('c1', { disconnected_at: DISCONNECTED })
  const row = (purges: PurgeLike[], c: ConnectionLike = gone) => everyRow(view([c], { purges }))[0]!
  const LONG = 'This can take a while for a large mailbox. You can leave this page.'

  it.each(['queued', 'running'] as const)('%s: Removing… with the line, no action, and its id to poll', (status) => {
    const r = row([purge({ status })])
    expect(r.status).toEqual({ text: 'Removing…', tone: 'warning' })
    expect(r.meta).toContain(LONG)
    expect(r.actions).toEqual([])
    expect(r.pollPurgeId).toBe('p1')
  })

  it('done after the disconnect: Removed with the counts, no action, nothing to poll', () => {
    const r = row([done('2026-12-04T09:00:00.000Z')])
    expect(r.status).toEqual({ text: 'Removed', tone: 'neutral' })
    expect(r.meta).toContain(
      'Deleted 4 messages, 4 threads and 2 attachments. 1 message stayed because another mailbox or a form also has it.',
    )
    expect(r.meta).not.toContain(LONG)
    expect(r.actions).toEqual([])
    expect(r.pollPurgeId).toBeUndefined()
  })

  it('the counts line: singular, plural, and no second sentence when nothing stayed', () => {
    const one = { ...COUNTS, messages_removed: 1, threads_removed: 1, files_removed: 0, messages_detached: 0 }
    expect(row([done('2026-12-04T09:00:00.000Z', { counts: one })]).meta).toContain(
      'Deleted 1 message, 1 thread and 0 attachments.',
    )
    const two = { ...COUNTS, messages_detached: 2 }
    expect(row([done('2026-12-04T09:00:00.000Z', { counts: two })]).meta).toContain(
      'Deleted 4 messages, 4 threads and 2 attachments. 2 messages stayed because another mailbox or a form also has them.',
    )
  })

  it('done before a later disconnect sets nothing: the mail captured since can be removed', () => {
    const r = row([done('2026-12-02T09:00:00.000Z')])
    expect(r.status).toEqual({ text: 'Disconnected', tone: 'neutral' })
    expect(r.actions).toEqual(['purge'])
  })

  it('done before a later reconnect sets nothing on the live row', () => {
    const r = row([done('2026-12-02T09:00:00.000Z')], conn('c1'))
    expect(r.status).toEqual({ text: 'Connected', tone: 'neutral' })
    expect(r.actions).toContain('purge')
    expect(r.pollPurgeId).toBeUndefined()
  })

  it('an unfinished record on a live row shows Removing… and offers no Remove', () => {
    const r = row([purge({ status: 'running' })], conn('c1'))
    expect(r.status.text).toBe('Removing…')
    expect(r.actions).not.toContain('purge')
  })

  it("only the account's newest record counts, whatever order they come in", () => {
    const older = done('2026-12-04T09:00:00.000Z', { id: 'p1', created_at: '2026-12-04T08:00:00.000Z' })
    const newer = purge({ id: 'p2', created_at: '2026-12-04T09:30:00.000Z' })
    for (const purges of [
      [older, newer],
      [newer, older],
    ])
      expect(row(purges).pollPurgeId).toBe('p2')
  })

  it("another account's record sets nothing", () => {
    expect(row([purge({ account_id: 'sub-other' })]).actions).toEqual(['purge'])
    expect(row([purge({ provider: 'other' })]).actions).toEqual(['purge'])
  })

  it('an unread address still shows the status (only the action needs it)', () => {
    const v = view([gone], { purges: [purge()], addresses: { c1: null } })
    expect(v.disconnected[0]!.status.text).toBe('Removing…')
  })
})

describe("the typed address (861.5, the server's rule 870.3)", () => {
  const address = 'Mailbox-ä@e2e.test'
  it.each([
    ['Mailbox-ä@e2e.test', true],
    ['mailbox-ä@e2e.test', true],
    ['MAILBOX-ä@E2E.TEST', true],
    ['', false],
    ['Mailbox-ä@e2e.test ', false],
    [' Mailbox-ä@e2e.test', false],
    ['Mailbox-Ä@e2e.test', false],
    ['Mailbox-ä@e2e.tes', false],
  ])('%j -> %s', (typed, expected) => {
    expect(confirmsAddress(typed, address)).toBe(expected)
  })

  it('folds only A to Z: the Kelvin sign is not a k', () => {
    expect(confirmsAddress('K@x.test', 'k@x.test')).toBe(false)
  })
})

// [[CORE932]] group 5 (D12): a purge row whose record has a `failure` says so under Removing…; no other row does.
describe('a purge that keeps failing (932 D12)', () => {
  const RETRYING = 'The last attempt failed. Vibase retries automatically.'
  const FAILURE = {
    code: 'object_store',
    at: '2026-12-04T10:00:00.000Z',
    attempts: 2,
    retry_at: '2026-12-04T10:02:00.000Z',
  } as const
  const row = (purges: PurgeLike[]) => everyRow(view([conn('c1', { disconnected_at: DISCONNECTED })], { purges }))[0]!

  it.each([
    ['queued', 'queued'],
    ['running', 'running'],
  ] as const)(
    'a %s record with a failure: Removing… with the hint, then the line, and the record is still polled',
    (_n, status) => {
      const r = row([purge({ status, failure: FAILURE })])
      expect(r.status).toEqual({ text: 'Removing…', tone: 'warning' })
      expect(r.meta.slice(-2)).toEqual([PURGE_TAKES_LONG, RETRYING])
      expect(r.pollPurgeId).toBe('p1')
      expect(JSON.stringify(r)).not.toContain('object_store')
    },
  )

  it.each([
    ['no failure key', purge()],
    ['a null failure', purge({ failure: null })],
    ['a running record, null failure', purge({ status: 'running', failure: null })],
  ])('%s: no line', (_n, record) => {
    expect(row([record]).meta.at(-1)).toBe(PURGE_TAKES_LONG)
    expect(row([record]).meta).not.toContain(RETRYING)
  })

  it('a done record never shows the line, whatever it carries', () => {
    const r = row([done('2026-12-04T11:00:00.000Z', { failure: FAILURE })])
    expect(r.status.text).toBe('Removed')
    expect(r.meta.join('\n')).not.toContain(RETRYING)
  })
})
