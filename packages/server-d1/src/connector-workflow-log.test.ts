import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// [[CHN1081]] groups 5 and 6 (#1082, 1082.1): every throw out of the run of the class `connectorWorkflow` returns writes one `[connector] <id>: workflow <key> failed (<name>)` line and is rethrown unchanged; never the message, the event
// or the payload; nothing on success. The host composition is replaced by a fake: the wrapper is the unit.
vi.mock('cloudflare:workers', () => ({
  waitUntil: () => {},
  WorkflowEntrypoint: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}))
vi.mock('./schema-file-text.js', () => ({ schemaFileText: '{ "version": 1, "define": {} }' }))
let hostBehaviour: () => unknown = () => ({ host: true })
vi.mock('./instance.js', () => ({
  connectorHost: async () => hostBehaviour(),
}))

const MARKER = 'SECRET-MARKER-1081'
class QuotaExceeded extends Error {
  override name = 'QuotaExceeded'
}
let runBehaviour: (event: unknown) => Promise<unknown> = async () => 'done'
class Flow {
  async run(event: unknown, _step: unknown, _host: unknown) {
    return runBehaviour(event)
  }
}
const connector = { id: 'mailer', workflows: { sync: Flow } } as never
let core: typeof import('./core.js')
let errors: ReturnType<typeof vi.spyOn>
beforeEach(async () => {
  vi.resetModules()
  hostBehaviour = () => ({ host: true })
  runBehaviour = async () => 'done'
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  core = await import('./core.js')
})
afterEach(() => vi.restoreAllMocks())

const start = (key = 'sync', event: unknown = { payload: {} }) => {
  const Wrapped = core.connectorWorkflow(connector, key) as unknown as new (
    ctx: unknown,
    env: unknown,
  ) => { run(event: unknown, step: unknown): Promise<unknown> }
  return new Wrapped({}, {}).run(event, {})
}
const lines = () => errors.mock.calls.map((c: unknown[]) => c.join(' '))

describe('CHN1081 group 5: a failed connector Workflow is logged by name and rethrown', () => {
  it('the connector’s run throws a named error class: one line with the connector id, the key and the name; the same object is rethrown', async () => {
    const boom = new QuotaExceeded('too many')
    runBehaviour = async () => {
      throw boom
    }
    await expect(start()).rejects.toBe(boom)
    expect(lines()).toEqual(['[connector] mailer: workflow sync failed (QuotaExceeded)'])
  })
  it('the host’s resolution throws: logged the same way and rethrown unchanged', async () => {
    const boom = new TypeError('no host')
    hostBehaviour = () => {
      throw boom
    }
    await expect(start()).rejects.toBe(boom)
    expect(lines()).toEqual(['[connector] mailer: workflow sync failed (TypeError)'])
  })
  it('a key the connector does not declare: the "declares no Workflow" error is logged by the key and rethrown', async () => {
    const err = await start('ghost').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('the connector mailer declares no Workflow "ghost"')
    expect(lines()).toEqual(['[connector] mailer: workflow ghost failed (Error)'])
  })
  it('a thrown value that is not an Error is logged as "error"', async () => {
    runBehaviour = async () => {
      throw 'plain string'
    }
    await expect(start()).rejects.toBe('plain string')
    expect(lines()).toEqual(['[connector] mailer: workflow sync failed (error)'])
  })
})

describe('CHN1081 group 6: never the message, nothing on success', () => {
  it('an error whose message and an event payload carry a marker: no argument of any console.error call contains it', async () => {
    runBehaviour = async () => {
      throw new QuotaExceeded(`leaked ${MARKER}`)
    }
    await expect(start('sync', { payload: { token: MARKER }, instanceId: MARKER })).rejects.toThrow()
    expect(errors).toHaveBeenCalledTimes(1)
    for (const call of errors.mock.calls) for (const arg of call) expect(JSON.stringify(arg)).not.toContain(MARKER)
    expect(JSON.stringify(errors.mock.calls)).not.toContain('leaked')
  })
  it('a successful run returns the connector’s answer and logs nothing', async () => {
    runBehaviour = async () => ({ ok: 1 })
    expect(await start()).toEqual({ ok: 1 })
    expect(errors).not.toHaveBeenCalled()
  })
})
