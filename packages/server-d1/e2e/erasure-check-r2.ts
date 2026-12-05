// [[CORE904]] E2E, the last step, run AFTER the dev server is stopped: the local R2 bucket holds nothing under the prefix of the erased thread's message and not
// its attachment blob, and still holds the objects of the thread that is kept. Reads the seed `erasure.e2e.ts` saved.
//   pnpm exec tsx e2e/erasure-check-r2.ts
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getPlatformProxy } from 'wrangler'

const seed = JSON.parse(
  readFileSync(fileURLToPath(new URL('../e2e-screenshots/erasure-seed.json', import.meta.url)), 'utf8'),
) as { gone: string[]; kept: string[] }
type Bucket = { list(o: { prefix: string }): Promise<{ objects: { key: string }[] }> }
const proxy = await getPlatformProxy<{ BODIES: Bucket }>({ persist: true, remoteBindings: false })
try {
  const keys = async (prefix: string) => (await proxy.env.BODIES.list({ prefix })).objects.map((o) => o.key)
  const failures: string[] = []
  if (!seed.gone.some((k) => k.includes('/v1/')) || !seed.gone.some((k) => k.endsWith('/blob')) || !seed.kept.length)
    failures.push('the seed names no message object, attachment blob or kept object to check')
  // A message's prefix is the part of its object keys before the version: nothing may be left under an erased message's.
  for (const prefix of new Set(seed.gone.filter((k) => k.includes('/v1/')).map((k) => k.split('/v1/')[0]!))) {
    const left = await keys(`${prefix}/`)
    if (left.length) failures.push(`still under an erased message's prefix: ${left.join(', ')}`)
  }
  for (const key of seed.gone) if ((await keys(key)).includes(key)) failures.push(`still there: ${key}`)
  for (const key of seed.kept) if (!(await keys(key)).includes(key)) failures.push(`missing: ${key}`)
  console.log(`gone checked: ${seed.gone.length}; kept checked: ${seed.kept.length}`)
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else console.log('R2: PASS')
} finally {
  await proxy.dispose()
}
