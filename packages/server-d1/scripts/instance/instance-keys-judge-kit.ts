// [[CHN750]] group 5: the Worker's own judge of a pair of instance keys, shared by the suites of the four generators (`init`, both setup front-ends, the upgrade/redeploy runner).
// The judge is [[CHN748]]'s instance check, asked as the owner of a composed D1 Worker, and the Worker's configuration parser.
import { parseGmailConfig } from '@vibase/api'
import { expect } from 'vitest'
import { openSettingsKit, request, SETTINGS_URL } from '../../src/test/connector-settings-kit.js'

export async function expectWorkerAccepts(keys: {
  CREDENTIALS_KEY: string | undefined
  OAUTH_STATE_SECRET: string | undefined
}): Promise<void> {
  expect(parseGmailConfig({ CREDENTIALS_KEY: keys.CREDENTIALS_KEY }).problems).not.toContain('CREDENTIALS_KEY')
  const k = await openSettingsKit()
  try {
    await k.reset()
    const worker = k.compose(keys)
    const owner = await k.person('owner')
    const answer = await request(worker, 'GET', SETTINGS_URL, { token: await owner.session() })
    expect(answer.status, answer.text).toBe(200)
    expect(answer.body.instance).toEqual({ ready: true, missing: [] })
  } finally {
    await k.dispose()
  }
}
