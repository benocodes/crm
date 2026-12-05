import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, erase, openEngineKit, world, PAT, type World } from '../test/erasure-engine-kit.js'

// [[CORE878]] group 3 ([[CORE875]] D7, D14): a kept interaction loses the person, its old events are scrubbed and it gets one new `interaction.updated`.
let kit: ErasureKit
let w: World
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  w = await world(kit)
})

const participantsOf = (interactionId: string) =>
  kit.all(
    'select p.identity_id, p.role, p.name, i.value from interaction_participants p join identities i on i.id = p.identity_id where p.interaction_id = ? order by p.role, p.identity_id',
    interactionId,
  )
const eventsOf = (id: string) => kit.all('select * from events where resource_id = ? order by seq', id)

describe('kept interactions lose the person (D7)', () => {
  it("takes the person's rows out of captured and logged interactions with others or kept, keeping the interaction", async () => {
    const id = await w.queue()
    const before = new Map(
      await Promise.all(
        w.losing.map(
          async (i) =>
            [
              i,
              {
                row: (await kit.all('select * from interactions where id = ?', i))[0]!,
                participants: await participantsOf(i),
                events: await eventsOf(i),
              },
            ] as const,
        ),
      ),
    )
    // Captured ones had events naming Pat; the logged rows are seeded directly, so they have none yet.
    expect(JSON.stringify(before.get(w.others1.interactionId)!.events)).toContain(`Name of ${PAT}`)
    await erase(kit, id)
    for (const i of w.losing) {
      const was = before.get(i)!
      expect(
        was.participants.some((p) => (p.value as string).startsWith('pat')),
        i,
      ).toBe(true)
      const now = await participantsOf(i)
      expect(now, i).toEqual(was.participants.filter((p) => !(p.value as string).startsWith('pat')))
      expect((await kit.all('select * from interactions where id = ?', i))[0], i).toEqual(was.row)

      const events = await eventsOf(i)
      expect(events, i).toHaveLength(was.events.length + 1)
      for (const e of events.slice(0, -1)) expect([e.before, e.after, e.scrubbed_at], i).toEqual([null, null, RUN_AT])
      const added = events.at(-1)!
      expect([added.type, added.actor_id, added.before, added.scrubbed_at], i).toEqual([
        'interaction.updated',
        kit.e.user2Id.toLowerCase(),
        null,
        null,
      ])
      const record = JSON.parse(added.after as string)
      expect(record.id).toBe(i)
      expect(record.participants.map((p: { identity_id: string }) => p.identity_id).sort(), i).toEqual(
        now.map((p) => p.identity_id).sort(),
      )
      expect(JSON.stringify(record), i).not.toContain(PAT)
    }
  })

  it('writes one interaction.updated per interaction however many rows of the person it holds', async () => {
    // Pat takes part twice in one interaction, under both addresses.
    const [alt] = await kit.all("select id from identities where value = 'pat.alt@person.test'")
    await kit.all(
      "insert into interaction_participants (id, interaction_id, identity_id, role, created_by, created_at) values (?, ?, ?, 'cc', ?, ?)",
      '0192f000-0000-7000-8000-0000000000aa',
      w.othersLog,
      alt!.id,
      kit.e.userId,
      RUN_AT,
    )
    await erase(kit, await w.queue())
    expect((await eventsOf(w.othersLog)).map((e) => e.type)).toEqual(['interaction.updated'])
    expect(await participantsOf(w.othersLog)).toHaveLength(1)
  })

  it('adds no event for any interaction that did not name the person, or that chunk (2) removes', async () => {
    const id = await w.queue()
    const untouched = [w.unrelated.interactionId, w.others2.interactionId, w.onlyLog, w.listedLog]
    const before = await Promise.all(untouched.map(eventsOf))
    await erase(kit, id)
    expect(await Promise.all(untouched.map(eventsOf))).toEqual(before)
    const updated = await kit.all("select resource_id from events where type = 'interaction.updated'")
    expect(updated.map((r) => r.resource_id).sort()).toEqual([...w.losing].sort())
  })

  it('keeps a soft-deleted logged interaction with others, and it loses the person the same way', async () => {
    await kit.all('update interactions set deleted_at = ? where id = ?', RUN_AT, w.othersLog)
    await erase(kit, await w.queue())
    expect(await participantsOf(w.othersLog)).toHaveLength(1)
    expect((await eventsOf(w.othersLog)).map((e) => e.type)).toEqual(['interaction.updated'])
  })

  // 878.19: as the classifier tells them apart. A row with no message is a logged touch whatever its origin says.
  it('an interaction with no message is judged as a logged one, not by its origin', async () => {
    const [pat] = await kit.all("select id from identities where value = 'pat@person.test'")
    const [owner] = await kit.all("select id from identities where value = 'owner@vibase.test'")
    const bare = await kit.logged([pat!.id as string, owner!.id as string], { origin: 'captured' })
    const id = await w.queue()
    expect((await kit.classify(w.contact)).unless_kept.interactions).toContain(bare)
    await erase(kit, id)
    // So chunk (2) removes it, as a logged touch only between them and the team; it is never given D7's event.
    expect(await kit.all('select id from interactions where id = ?', bare)).toEqual([])
    expect(await eventsOf(bare)).toEqual([])
  })
})
