// Shared by the suites: a fake Workflow binding that keeps instances by id like the platform, an event record and the env of an automation registered under a name (DX1051).
export const EVENT_ID = '0192f4a0-0000-7000-a000-0000000000e1'
export const API_KEY = 'vk_test_0123456789abcdef'

export function eventRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT_ID,
    type: 'contact.created',
    resource_type: 'contact',
    resource_id: '0192f4a0-0000-7000-8000-000000000001',
    actor_id: '0192f4a0-0000-7000-8000-000000000009',
    before: null,
    after: { id: '0192f4a0-0000-7000-8000-000000000001', name: 'Ada' },
    created_at: '2026-12-12T12:00:00.000Z',
    ...overrides,
  }
}

/** Keeps instances by id like the platform: a second `create` with a used id throws. */
export class FakeWorkflow {
  instances = new Map<string, unknown>()
  creates: Array<{ id: string; params: unknown }> = []
  failWith: Error | null = null
  async create(options: { id: string; params: unknown }) {
    this.creates.push(options)
    if (this.failWith) throw this.failWith
    if (this.instances.has(options.id)) throw new Error('instance.already_exists')
    this.instances.set(options.id, options.params)
    return { id: options.id }
  }
  async get(id: string) {
    if (!this.instances.has(id)) throw new Error('instance.not_found')
    return { id }
  }
}

/** The env of a Worker whose automations are registered as `names`: the origin and each name's own secret, `deal-stage` as `VIBASE_API_KEY_DEAL_STAGE`. */
export function makeEnv(...names: string[]) {
  const keys = Object.fromEntries(names.map((n) => [`VIBASE_API_KEY_${n.toUpperCase().replaceAll('-', '_')}`, API_KEY]))
  return { env: { VIBASE_URL: 'https://api.acme.test', ...keys } }
}
