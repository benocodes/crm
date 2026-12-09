import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { createApp } from '../rest/app.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { jobDriver, openJobCases, TABLE, type JobCase, type JobCases } from '../test/job-workflow-kit.js'
import { JOB_ERROR_CODES, type JobKind } from './job-runner.js'
import { connectionPurges } from '../resources/connection-purges.js'
import { erasures } from '../resources/erasures.js'

// [[CORE932]] ([[CORE919]] D11, planner rules 932.1 to 932.4): the `failure` field of `connection_purges` and `erasures`, derived from the record's own row.
// Groups: 1 the read shape (matrix: kind x no failure, failing, done after failures), 2 written by the real paths, 3 never leaks, 4 one vocabulary.
const PATH = { purge: '/meta/v1/connection-purges', erasure: '/meta/v1/erasures' } as const
const MIN = 60_000
const iso = (ms: number) => new Date(ms).toISOString()
const FAILURE_KEYS = ['at', 'attempts', 'code', 'retry_at']

const registry = createVibaseRegistry()
const request = (c: JobCase, path: string, init: RequestInit = {}) =>
  createApp({ registry, userAuthenticator: fakeUserAuthenticator(), storage: () => c.e.binding }).request(path, {
    ...init,
    headers: {
      authorization: `Bearer ${mintTestUserToken({ userId: c.e.userId, organizationId: c.e.organizationId, scopes: ['connections:read', 'contacts:read'], kind: 'user' })}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
  })
const rest = async (c: JobCase, path: string) => {
  const res = await request(c, path)
  expect(res.status, path).toBe(200)
  return (await res.json()) as any
}
const get = (c: JobCase) => rest(c, `${PATH[c.kind]}/${c.id}`)
const list = async (c: JobCase) => (await rest(c, PATH[c.kind])).data as any[]
/** The record's `failure` as REST get and list answer it (they must agree). */
async function failureOf(c: JobCase) {
  const got = (await get(c)).failure
  const listed = (await list(c)).find((r) => r.id === c.id)
  expect(listed.failure).toEqual(got)
  return got
}
const mcp = async (c: JobCase, name: string, args: Record<string, unknown>) => {
  const res = await request(c, '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await res.text()
  const data = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .find((l) => l.startsWith('data: '))!
        .slice(6)
  return (JSON.parse(data) as any).result
}
const fails = (c: JobCase) => ({
  ...c.store,
  async delete() {
    throw new Error('boom: orgs/secret/key owner@vibase.test')
  },
})

describe.each<JobKind>(['purge', 'erasure'])('the failure field of a %s', (kind) => {
  let cases: JobCases
  let c: JobCase
  beforeAll(async () => {
    cases = await openJobCases(kind)
  })
  afterAll(() => cases.close())
  beforeEach(async () => {
    c = await cases.reset()
  })

  describe('group 1: the read shape', () => {
    it('no failure: failures 0 reads null, a stale error code notwithstanding', async () => {
      expect(await failureOf(c)).toBeNull()
      await c.set({ last_error_code: 'drift', last_error_at: iso(c.t.now), failures: 0 })
      expect(await failureOf(c)).toBeNull()
      // null round-trips as null, never as the text "null"
      expect((await get(c)).failure).toBe(null)
    })

    it('failing: the four keys, values equal to the columns', async () => {
      await c.set({
        last_error_code: 'object_store',
        last_error_at: iso(c.t.now - MIN),
        failures: 3,
        retry_at: iso(c.t.now + 4 * MIN),
      })
      const expected = {
        code: 'object_store',
        at: iso(c.t.now - MIN),
        attempts: 3,
        retry_at: iso(c.t.now + 4 * MIN),
      }
      expect(await failureOf(c)).toEqual(expected)
      expect((await mcp(c, `${TABLE[kind]}_get`, { id: c.id })).structuredContent.failure).toEqual(expected)
    })

    it('done after failures: null (932.2)', async () => {
      await c.set({ last_error_code: 'drift', last_error_at: iso(c.t.now), failures: 2, retry_at: iso(c.t.now + MIN) })
      expect(await failureOf(c)).not.toBeNull()
      await c.markDone()
      expect(await failureOf(c)).toBeNull()
    })
  })

  describe('group 2: written by the real paths', () => {
    it('an object-store failure at the step seam, counted up, then cleared by progress', async () => {
      const driver = jobDriver(c.e, fails(c), c.t, c.definitions)
      expect(await driver.run()).toMatchObject({ outcome: 'failed', code: 'object_store' })
      let row = await c.record()
      // every writer that raises failures also sets the time and the retry
      expect(typeof row.last_error_at).toBe('string')
      expect(typeof row.retry_at).toBe('string')
      expect(await failureOf(c)).toEqual({
        code: 'object_store',
        at: row.last_error_at,
        attempts: 1,
        retry_at: row.retry_at,
      })
      // past the kept lease and the back-off: it fails again, attempts 2
      c.advance(3 * 3_600_000)
      expect(await driver.run()).toMatchObject({ outcome: 'failed', code: 'object_store' })
      row = await c.record()
      expect(await failureOf(c)).toEqual({
        code: 'object_store',
        at: row.last_error_at,
        attempts: 2,
        retry_at: row.retry_at,
      })
      // a following step that makes progress reads null again
      c.advance(3 * 3_600_000)
      const healthy = jobDriver(c.e, c.store, c.t, c.definitions)
      expect((await healthy.dispatch()).outcome).toBe('started')
      // one key per call, so the step ends part-way: progress, not the end
      await healthy.step({ maxKeys: 1 })
      expect((await c.record()).status).not.toBe('done')
      expect(await failureOf(c)).toBeNull()
      expect(await c.record()).toMatchObject({ failures: 0, retry_at: null })
    })

    it('a lapsed lease recorded by the claim', async () => {
      await c.set({ lease_token: 'dead', lease_until: iso(c.t.now - 1), failures: 0 })
      const driver = jobDriver(c.e, c.store, c.t, c.definitions)
      expect(await driver.dispatch()).toEqual({ outcome: 'backoff' })
      const row = await c.record()
      expect(typeof row.last_error_at).toBe('string')
      expect(typeof row.retry_at).toBe('string')
      expect(await failureOf(c)).toEqual({
        code: 'lapsed',
        at: row.last_error_at,
        attempts: 1,
        retry_at: row.retry_at,
      })
    })
  })

  describe('group 3: never leaks', () => {
    it('exactly the four keys, a stored class, no message, and absent from every event of the record', async () => {
      const driver = jobDriver(c.e, fails(c), c.t, c.definitions)
      expect(await driver.run()).toMatchObject({ outcome: 'failed' })
      const failure = await failureOf(c)
      expect(Object.keys(failure).sort()).toEqual(FAILURE_KEYS)
      expect(JOB_ERROR_CODES as readonly string[]).toContain(failure.code)
      expect(JSON.stringify(failure)).not.toMatch(/boom|orgs\/|@/)
      // finished by a healthy run: the claim's and the finish's `.updated` events are on the record, and none carries `failure`
      c.advance(3 * 3_600_000)
      expect(await jobDriver(c.e, c.store, c.t, c.definitions).run()).toMatchObject({ outcome: 'done' })
      const events = await c.events()
      expect(events.length).toBeGreaterThan(0)
      for (const ev of events) {
        for (const side of [ev.before, ev.after] as Array<Record<string, unknown> | null>)
          if (side) expect(Object.keys(side), JSON.stringify(ev.type)).not.toContain('failure')
      }
    })
  })
})

describe('group 4: one vocabulary', () => {
  it('the record schemas carry failure with the code enum equal to JOB_ERROR_CODES, lapsed included', () => {
    expect([...JOB_ERROR_CODES].sort()).toEqual(
      ['connection_live', 'done', 'drift', 'foreign_key', 'internal', 'lapsed', 'not_found', 'object_store'].sort(),
    )
    for (const def of [connectionPurges, erasures]) {
      const failure = (def.record.shape as any).failure.unwrap().unwrap()
      expect(Object.keys(failure.shape).sort()).toEqual(FAILURE_KEYS)
      expect([...failure.shape.code.options].sort()).toEqual([...JOB_ERROR_CODES].sort())
    }
  })

  it('schema.get describes failure on both resources: kind json, read-only, the keys and every code in the text', async () => {
    const cases = await openJobCases('erasure')
    try {
      const c = await cases.reset()
      const doc = (
        await c.e.run(
          await (registry.get('schema.get') as TenantOperation).prepare(c.e.env(), {
            params: {},
            query: {},
            body: undefined,
          }),
        )
      ).value as any
      for (const table of ['connection_purges', 'erasures']) {
        const field = doc.tables.find((t: any) => t.name === table).derived.find((d: any) => d.name === 'failure')
        expect(field, table).toMatchObject({ kind: 'json', writable: false, filters: [], sortable: false })
        for (const word of [...FAILURE_KEYS, ...JOB_ERROR_CODES]) expect(field.description, table).toContain(word)
      }
    } finally {
      await cases.close()
    }
  })
})
