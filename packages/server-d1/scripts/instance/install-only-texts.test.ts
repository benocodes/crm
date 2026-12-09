// [[OPS757]] ([[OPS723]] D10): the console texts of the `vibase-server` path never tell a finished instance to re-run setup. Group 1: the Gmail "off" line per front-end and provider. Group 2: the hand-off round trip of the
// setup re-runs that are kept (an unfinished install, D5's missing control_d1): the command they name accepts the state they are printed in.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerD1, type WorkerD1 } from '../../src/test/kit.js'
import { gmailOffLine } from '../setup/gmail.js'
import {
  ALL_MIGRATIONS,
  NONE_ARGS,
  setupWorld,
  type SetupWorld,
  type SetupWorldOptions,
  type Sim,
} from './setup-kit.js'
import { runSetup } from './setup-kit.js'
import { ext, putFolderSchema } from './schema-file-kit.js'
import { CONTROL_ALL, CONTROL_UUID, cleanup, controlSettings, noControlSettings, UUID } from './test-kit.js'

const FILE = '/tmp/demo.env'
const HOST = 'api.demo.invalid'
const OFF = `gmail: off (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set in ${FILE}): `
const APP = `add it later on https://${HOST}/app/accounts`
const INSTALL_ONLY =
  'Gmail on --auth none is set at install only; setup accepts a re-run only before there is an owner or a custom schema'

describe('group 1: gmailOffLine per front-end and provider (745.7, supersedes 750.16 for vibase-server)', () => {
  it.each([
    ['setup:remote', 'none', `${OFF}add them and re-run setup`],
    ['setup:remote', 'better-auth', `${OFF}${APP}`],
    ['setup:remote', 'clerk', `${OFF}${APP}`],
    ['vibase-server', 'none', `${OFF}${INSTALL_ONLY}`],
    ['vibase-server', 'better-auth', `${OFF}${APP}`],
    ['vibase-server', 'clerk', `${OFF}${APP}`],
  ] as const)('%s, --auth %s', (frontEnd, auth, line) => {
    expect(gmailOffLine(FILE, { auth, apiHost: HOST }, frontEnd)).toBe(line)
  })
  it("the default front-end is setup:remote, so the shared caller keeps main's line byte for byte", () => {
    expect(gmailOffLine(FILE, { auth: 'none', apiHost: HOST })).toBe(`${OFF}add them and re-run setup`)
  })
})

let d1: WorkerD1
beforeAll(async () => {
  d1 = await openWorkerD1()
}, 60_000)
afterAll(async () => {
  await d1.dispose()
})
afterEach(async () => {
  cleanup()
  await d1.reset()
})

const migrated = (over: Partial<Sim> = {}): Partial<Sim> => ({
  d1s: [
    { uuid: UUID, name: 'vault-demo' },
    { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
  ],
  r2s: ['vault-demo-bodies'],
  applied: [...ALL_MIGRATIONS],
  controlApplied: [...CONTROL_ALL],
  deployed: { version: '0.1.0', commit: 'abc1234' },
  ...over,
})
const world = (o: Partial<SetupWorldOptions> = {}): SetupWorld =>
  setupWorld({ d1, terminal: true, answers: ['y', 'y', 'y', 'y'], ...o })

describe('group 2: kept re-runs of setup accept the state they are printed in', () => {
  it('the Gmail line on --auth none is printed by a fresh install, and the same command runs again (no owner, no schema)', async () => {
    const s = world({ sim: {} })
    expect(await runSetup(NONE_ARGS, s.w.deps), s.w.all()).toBe(0)
    expect(s.w.all()).toContain(INSTALL_ONLY)
    expect(s.w.all()).not.toContain('re-run setup')
    expect(await runSetup(NONE_ARGS, s.w.deps), s.w.all()).toBe(0)
    expect(s.w.err.join('\n')).not.toMatch(/setup only installs/)
  })
  it('absence mutation: the same fixture finished (an owner) is refused, so the line is only printed where setup accepts a re-run', async () => {
    const s = world({ sim: {} })
    await runSetup(NONE_ARGS, s.w.deps)
    s.sim.owners = 1
    expect(await runSetup(NONE_ARGS, s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/setup only installs/)
  })
  it('D5 ([[DX956]] D4): "empty the folder\'s schema file, run setup again" is accepted once its define is empty', async () => {
    const s = world({ sim: migrated({ owners: 0 }), settings: noControlSettings() })
    const file = putFolderSchema(s.w.folder, ext.a())
    expect(await runSetup(NONE_ARGS, s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).toContain(
      `refuses while ${file} declares custom objects or fields: empty its define, run setup again`,
    )
    putFolderSchema(s.w.folder, ext.empty())
    s.w.err.length = 0
    expect(await runSetup(NONE_ARGS, s.w.deps), s.w.all()).toBe(0)
    expect(s.w.err.join('\n')).not.toMatch(/setup only installs/)
  })
  it('absence mutation: the same fixture finished (control_d1 recorded, an owner counted) prints no repair text, and is still refused after the key is removed', async () => {
    const s = world({
      sim: migrated({ owners: 1 }),
      settings: controlSettings({ vars: { AUTH_PROVIDER: '' } }),
    })
    putFolderSchema(s.w.folder, ext.a())
    expect(await runSetup(NONE_ARGS, s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).not.toContain('run setup again')
    expect(s.w.err.join('\n')).toMatch(/an owner \(/)
    putFolderSchema(s.w.folder, ext.empty())
    s.w.err.length = 0
    expect(await runSetup(NONE_ARGS, s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/setup only installs/)
  })
})
