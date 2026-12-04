import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { r2ObjectStore, type R2BucketLike } from '@vibase/api'

// [[CHN864]] P3: the R2 adapter's prefix listing on a real R2 binding (local workerd), past R2's page of 1000 keys. The purge's objects phase deletes
// what this answers, so a listing that stops early leaves objects behind for good.
let mf: Miniflare
let bucket: R2BucketLike
beforeAll(async () => {
  mf = new Miniflare({
    port: 0,
    modules: true,
    script: 'export default { fetch: () => new Response() }',
    r2Buckets: { BODIES: `list-${crypto.randomUUID()}` },
  })
  bucket = (await mf.getR2Bucket('BODIES')) as unknown as R2BucketLike
})
afterAll(() => mf.dispose())

describe('r2ObjectStore.list on a real R2 binding', () => {
  it('answers every key under the prefix, across more than one page, and no key beside it', async () => {
    const store = r2ObjectStore(bucket)
    const keys = Array.from({ length: 1005 }, (_, i) => `orgs/o/messages/email/abc/v1/${String(i).padStart(4, '0')}`)
    for (let at = 0; at < keys.length; at += 50)
      await Promise.all(keys.slice(at, at + 50).map((k) => store.put(k, 'x')))
    await store.put('orgs/o/messages/email/abcd/v1/body.md', 'x')
    expect((await bucket.list({ prefix: 'orgs/o/messages/email/abc/' })).truncated).toBe(true)
    expect((await store.list('orgs/o/messages/email/abc/')).sort()).toEqual(keys)
    await store.delete(keys.slice(0, 1000))
    expect(await store.list('orgs/o/messages/email/abc/')).toEqual(keys.slice(1000))
  }, 60_000)
})
