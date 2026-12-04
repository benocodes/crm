import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { scrubEvents } from '@vibase/storage-d1/test'
import { openSenderKit, type SenderKit } from '../test/sender-kit.js'

// [[CHN858]] ([[CHN857]] D13): the dispatcher creates no delivery for a scrubbed event and goes on past it; a pending delivery whose event is scrubbed
// after dispatch is cancelled `cancelled_scope` at send, never sent.
let s: SenderKit
beforeAll(async () => {
  s = await openSenderKit()
})
afterAll(() => s.close())
beforeEach(() => s.reset())

/** Scrubs the events of the record `eventId` is about (the test-only staged helper; nothing in production scrubs yet). */
const scrub = async (eventId: string) => {
  const [row] = await s.k.all('select resource_id from events where id = ?', eventId)
  await scrubEvents(s.k.e.d1!, row!.resource_id as string)
}
const eventsOf = async (subscriptionId: string) => (await s.k.deliveries(subscriptionId)).map((r) => r.event_id).sort()

describe('dispatch (D13)', () => {
  it('creates no delivery for a scrubbed event, delivers its neighbours and ends past it', async () => {
    const { sub } = await s.subscribe()
    const first = await s.k.task('one')
    const gone = await s.k.task('two')
    const last = await s.k.task('three')
    await scrub(gone)
    await s.k.dispatch()
    expect(await eventsOf(sub.id)).toEqual([first, last].sort())
    expect(await s.k.cursorOf(sub.id)).toBe(last)

    await s.k.dispatch()
    expect(await eventsOf(sub.id), 'a second tick creates nothing').toEqual([first, last].sort())
    expect(await s.k.cursorOf(sub.id)).toBe(last)

    await s.send()
    expect(s.calls.map((c) => c.headers['webhook-id']).sort()).toEqual([first, last].sort())
  })

  it('a scrubbed event at the end of the feed creates nothing on any tick, and the cursor passes it with the next event', async () => {
    const { sub } = await s.subscribe()
    const first = await s.k.task('one')
    const gone = await s.k.task('two')
    await scrub(gone)
    await s.k.dispatch()
    await s.k.dispatch()
    expect(await eventsOf(sub.id)).toEqual([first])
    const next = await s.k.task('three')
    await s.k.dispatch()
    expect(await eventsOf(sub.id)).toEqual([first, next].sort())
    expect(await s.k.cursorOf(sub.id)).toBe(next)
  })

  it('a subscription whose cursor names an event scrubbed since is dispatched from there, never reported unknown', async () => {
    const { sub } = await s.subscribe()
    const first = await s.k.task('one')
    await s.k.dispatch()
    await scrub(first)
    const next = await s.k.task('two')
    const out = await s.k.dispatch()
    expect(out.unknownCursor).toBe(0)
    expect(await eventsOf(sub.id)).toEqual([first, next].sort())
    expect(await s.k.cursorOf(sub.id)).toBe(next)
  })
})

describe('send (D13, P4)', () => {
  it('a pending delivery whose event is scrubbed is cancelled with cancelled_scope and no request is made for it', async () => {
    const { sub } = await s.subscribe()
    const gone = await s.due(sub.id, 'to be purged')
    const kept = await s.due(sub.id, 'kept')
    await scrub(gone.event)
    const summary = await s.send()
    expect(summary).toMatchObject({ cancelled: 1, sent: 1 })
    expect(s.calls.map((c) => c.headers['webhook-id'])).toEqual([kept.event])
    expect(JSON.stringify(s.calls)).not.toContain('to be purged')
    expect(await s.row(gone.delivery)).toMatchObject({ status: 'cancelled', last_error: 'cancelled_scope' })
    expect((await s.row(kept.delivery)).status).toBe('delivered')

    s.advance(3_600_000)
    await s.send()
    expect(s.calls, 'a cancelled delivery is never taken up again').toHaveLength(1)
  })

  it('a retry of a delivery that failed before the scrub is cancelled, not sent again', async () => {
    const { sub } = await s.subscribe()
    const due = await s.due(sub.id, 'failed first')
    s.handler = () => new Response(null, { status: 500 })
    await s.send()
    expect(s.calls).toHaveLength(1)
    await scrub(due.event)
    s.advance(3_600_000)
    await s.send()
    expect(s.calls).toHaveLength(1)
    expect(await s.row(due.delivery)).toMatchObject({ status: 'cancelled', last_error: 'cancelled_scope' })
  })
})
