// [[OPS784]] group 2: the installer accepts what the button makes of the template. The template source's `wrangler.jsonc` and schema file, as the button leaves them (ids written, the Worker name overridden), go
// through cycle 1's preflight against the setup kit's fakes: no network.
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { preflight } from './button-install.js'
import { world as kitWorld } from './button-install-kit.js'
import { cleanup, CONTROL_UUID, mkTmp, UUID } from './test-kit.js'

const TEMPLATE = new URL('../../../release/template', import.meta.url).pathname
let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

/** The template copied as a clone; `ids` writes what the button writes (the provisioned databases' ids). */
function clone(o: { ids: boolean; edit?: (text: string) => string }): string {
  const dir = mkTmp('ops784-clone-')
  cpSync(TEMPLATE, dir, { recursive: true })
  const path = join(dir, 'wrangler.jsonc')
  let text = readFileSync(path, 'utf8')
  if (o.ids)
    text = text
      .replace('"database_name": "vibase-crm"', `"database_name": "vibase-crm", "database_id": "${UUID}"`)
      .replace(
        '"database_name": "vibase-control"',
        `"database_name": "vibase-control", "database_id": "${CONTROL_UUID}"`,
      )
  writeFileSync(path, o.edit ? o.edit(text) : text)
  return path
}
const sim = {
  d1s: [
    { uuid: UUID, name: 'vibase-crm' },
    { uuid: CONTROL_UUID, name: 'vibase-control' },
  ],
  r2s: ['vibase-bodies'],
}

describe('OPS784 group 2: the installer on the template', () => {
  it('with the ids the button writes and a valid override name, preflight reaches the guard with the template names', async () => {
    const s = kitWorld(pair, { env: { WRANGLER_CI_OVERRIDE_NAME: 'acme-crm' }, sim })
    const { record, mode } = await preflight({ config: clone({ ids: true }), dryRun: true }, s.w.deps)
    expect(mode).toBe('first install')
    expect(record.d1).toEqual({ name: 'vibase-crm', id: UUID })
    expect(record.control_d1).toEqual({ name: 'vibase-control', id: CONTROL_UUID })
    expect(record.r2_bucket).toBe('vibase-bodies')
    expect(record.workflow.name).toBe('vb-gmail-sync-acme-crm')
    expect(record.jobs_workflow).toEqual({ name: 'vb-jobs-acme-crm' })
    expect(record.worker).toBe('acme-crm')
  })
  it('with no ids it takes the adopt-by-name read', async () => {
    const s = kitWorld(pair, { env: { WRANGLER_CI_OVERRIDE_NAME: 'acme-crm' }, sim })
    const { record } = await preflight({ config: clone({ ids: false }), dryRun: true }, s.w.deps)
    expect(record.d1.id).toBe(UUID)
    expect(record.control_d1?.id).toBe(CONTROL_UUID)
    expect(s.w.wrangler.some((c) => c.args[0] === 'd1' && c.args[1] === 'list')).toBe(true)
  })
  it('the template is not the kit clone: a renamed binding in it is refused (absence check)', async () => {
    const s = kitWorld(pair, { env: { WRANGLER_CI_OVERRIDE_NAME: 'acme-crm' }, sim })
    const path = clone({ ids: true, edit: (t) => t.replace('"BODIES"', '"FILES"') })
    await expect(preflight({ config: path, dryRun: true }, s.w.deps)).rejects.toThrow(/BODIES/)
  })
})
