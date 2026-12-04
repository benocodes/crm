// [[CHN870]] E2E, the last step, run AFTER the dev server is stopped: the local R2 bucket holds none of the objects only mailbox A's mail brought and still
// holds the shared blob and the objects of the mail another mailbox holds. Reads the seed `purge.e2e.ts` saved.
//   pnpm exec tsx e2e/purge-check-r2.ts
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getPlatformProxy } from 'wrangler'

const seed = JSON.parse(
  readFileSync(fileURLToPath(new URL('../e2e-screenshots/purge-seed.json', import.meta.url)), 'utf8'),
) as { gone: string[]; kept: string[] }
type Bucket = { list(o: { prefix: string }): Promise<{ objects: { key: string }[] }> }
const proxy = await getPlatformProxy<{ BODIES: Bucket }>({ persist: true, remoteBindings: false })
try {
  const keys = async (prefix: string) => (await proxy.env.BODIES.list({ prefix })).objects.map((o) => o.key)
  const failures: string[] = []
  // A message's prefix is the part of its object keys before the version: nothing may be left under one only A's mail had.
  for (const prefix of new Set(seed.gone.filter((k) => k.includes('/v1/')).map((k) => k.split('/v1/')[0]!))) {
    const left = await keys(`${prefix}/`)
    if (left.length) failures.push(`still under an A-only prefix: ${left.join(', ')}`)
  }
  for (const key of seed.gone) if ((await keys(key)).includes(key)) failures.push(`still there: ${key}`)
  for (const key of seed.kept) if (!(await keys(key)).includes(key)) failures.push(`missing: ${key}`)
  console.log(`gone checked: ${seed.gone.length}, kept checked: ${seed.kept.length}`)
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  } else console.log('R2: PASS')
} finally {
  await proxy.dispose()
}
