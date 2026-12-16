// The declaration reader on real files ([[DX995]] groups 1 to 3, [[DX991]] D9): the real wrangler bundles, a real Node child imports the bundle.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { makeReader } from './reader.js'
import { cleanupFolders, realFolder, VALID } from './real-kit.js'

afterAll(cleanupFolders)

describe('the reader reads a real file', () => {
  it('answers on, scopes and the class name; a top-level marker runs and a step never does', async () => {
    const f = realFolder({
      '_lib/events.ts': `export const TYPES = ['contact.created', 'contact.updated']\n`,
      'probe.ts': `import { Automation, defineAutomation } from '@vibase/automation'
import { writeFileSync } from 'node:fs'
import { TYPES } from './_lib/events.js'
writeFileSync(${JSON.stringify('TOP')}, 'top')
const automation = defineAutomation({ on: TYPES, scopes: ['contacts:read', 'tasks:write'] })
export default automation
export class ProbeRun extends Automation<typeof automation> {
  async run(_event: unknown, step: { do(name: string, f: () => unknown): unknown }) {
    return step.do('marker', () => writeFileSync('STEP', 'step'))
  }
}
`,
    })
    const reader = makeReader(f.deps)
    const got = await reader.declarations(f.dir, [])
    expect(got.files).toEqual(['probe'])
    expect(got.declarations).toEqual([
      { name: 'probe', on: ['contact.created', 'contact.updated'], scopes: ['contacts:read', 'tasks:write'] },
    ])
    expect(reader.read.get('probe')?.className).toBe('ProbeRun')
    expect(existsSync(join(f.dir, 'TOP'))).toBe(true)
    expect(existsSync(join(f.dir, 'STEP'))).toBe(false)
  })
})

describe('the reader reads where and becomes (DX1035 D9)', () => {
  it('answers them in the wire form beside on and scopes, from a bundled file', async () => {
    const f = realFolder({
      'filtered.ts': `import { Automation, defineAutomation } from '@vibase/automation'
const automation = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read', 'deals:read'],
  where: { amount_minor: { gte: 10_000_000 }, currency: 'EUR' },
  becomes: { stage_id: { in: ['won-1', 'won-2'] } },
})
export default automation
export class Filtered extends Automation<typeof automation> {}
`,
      'plain.ts': VALID,
    })
    const got = await makeReader(f.deps).declarations(f.dir, [])
    const byName = Object.fromEntries(got.declarations.map((d) => [d.name, d]))
    expect(byName.filtered).toEqual({
      name: 'filtered',
      on: ['deal.stage_changed'],
      scopes: ['events:read', 'deals:read'],
      where: { amount_minor: ['gte.10000000'], currency: ['eq.EUR'] },
      becomes: { stage_id: ['in.(won-1,won-2)'] },
    })
    // A file without them reads as none: the keys are not there at all.
    expect(Object.keys(byName.plain!).sort()).toEqual(['name', 'on', 'scopes'])
  })
})

describe('the reader names the other files and reads only the named ones', () => {
  it('a broken other file does not block deploy <name>', async () => {
    const f = realFolder({ 'good.ts': VALID, 'broken.ts': 'export default (' })
    const got = await makeReader(f.deps).declarations(f.dir, ['good'])
    expect(got.files).toEqual(['broken', 'good'])
    expect(got.declarations.map((d) => d.name)).toEqual(['good'])
  })

  it('with no name, the broken file is a refusal that names it', async () => {
    const f = realFolder({ 'good.ts': VALID, 'broken.ts': 'export default (' })
    await expect(makeReader(f.deps).declarations(f.dir, [])).rejects.toThrow(
      /automations\/broken\.ts: it does not bundle/,
    )
  })

  it('skips *.d.ts, *.test.ts and _ folders; a folder with an index.ts is an automation ([[DX1059]] D1)', async () => {
    const f = realFolder({ 'a.ts': VALID, 'a.test.ts': 'x', 'types.d.ts': 'x', '_lib/b.ts': 'x', 'c/index.ts': VALID })
    expect((await makeReader(f.deps).declarations(f.dir, ['a'])).files).toEqual(['a', 'c'])
  })
})

describe('the reader holds no credential', () => {
  it("the author's top-level code sees none of the person's environment", async () => {
    const f = realFolder(
      {
        'spy.ts': `import { writeFileSync } from 'node:fs'
import { Automation, defineAutomation } from '@vibase/automation'
writeFileSync('ENV.json', JSON.stringify(process.env))
const automation = defineAutomation({ on: ['contact.created'], scopes: [] })
export default automation
export class Spy extends Automation<typeof automation> {}
`,
      },
      {
        env: {
          CLOUDFLARE_API_TOKEN: 'cf-token-SECRET',
          CLOUDFLARE_ACCOUNT_ID: 'cf-account-SECRET',
          VIBASE_API_KEY: 'vb-key-SECRET',
          VIBASE_PROFILE: 'p',
          MY_OTHER_SECRET: 'other-SECRET',
        },
      },
    )
    await makeReader(f.deps).declarations(f.dir, [])
    const seen = readFileSync(join(f.dir, 'ENV.json'), 'utf8')
    expect(seen).not.toMatch(/SECRET|CLOUDFLARE|VIBASE/)
  })
})
