// Test support for the automation commands ([[DX992]]): an instance folder (the instance commands' own world), a fake `vibase` that holds agents, keys and
// subscriptions and refuses as the real operations do, a fake Cloudflare account (Workers, their secrets, Workflows) behind the fake wrangler and the
// fake API, and one ordered log of every call to either. Nothing here reaches a network, a Cloudflare account or a real `vibase`.
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { ACCOUNT, makeWorld, mkTmp, validSettings, type World, type WorldOptions } from '../test-kit.js'
import type { InstanceDeps, RunResult } from '../types.js'
import { automationDeps } from './wire.js'
import type { D1Like } from '@vibase/storage-d1'
import { deployKeys } from './deploy-key.js'
import type {
  AutomationDeclaration,
  AutomationDeps,
  BuildRequest,
  DeployKeys,
  MintedKey,
  VibaseResult,
} from './ports.js'

export const SUBDOMAIN = 'acme'
export const API_ORIGIN = 'https://api.demo.invalid'
export const workerOf = (name: string) => `vb-auto-${name}-demo`
export const urlOf = (name: string) => `https://${workerOf(name)}.${SUBDOMAIN}.workers.dev/`
export const ALL_SCOPES = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']
export const CATALOG = [
  'contact.created',
  'contact.updated',
  'deal.created',
  'interaction.created',
  'interaction.updated',
  'task.created',
]
const AT = '2026-12-11T10:00:00.000Z'
const OWNER = '00000000-0000-7000-8000-000000000001'

export interface FakeAgent {
  id: string
  name: string
  scopes: string[]
  disabled_at: string | null
  /** [[DX1015]] D3: the automation the agent belongs to. */
  automation_name: string | null
}
export interface FakeKey {
  id: string
  agent_id: string
  value: string
  revoked_at: string | null
  expires_at?: string | null
}
export interface FakeWebhook {
  id: string
  agent_id: string
  url: string
  event_types: string[]
  status: 'active' | 'paused' | 'disabled'
  secret: string
  deleted: boolean
  /** [[DX1035]] D9: the conditions as the subscription was written (the server stores what it was given); `undefined`: a record from before them. */
  where?: Record<string, string | string[]> | null
  becomes?: Record<string, string | string[]> | null
}
export interface FakeWorker {
  secrets: Map<string, string>
  vars: Record<string, string>
  /** The Worker's own workers.dev route (`workers/scripts/<name>/subdomain`): off when the deploy stopped before enabling it. */
  subdomain?: boolean
}

/** What a `wrangler deploy` received: the config it was given, the bytes of the module that config's `main` names (when the file exists), and every `--var`. */
export interface Upload {
  worker: string
  args: string[]
  vars: Record<string, string>
  config: Record<string, unknown> | null
  bundle: string | null
}

export interface Call {
  tool: 'vibase' | 'wrangler'
  args: string[]
  input?: string
  env: Record<string, string>
  cwd: string
}

export interface Fake {
  agents: Map<string, FakeAgent>
  keys: Map<string, FakeKey>
  webhooks: Map<string, FakeWebhook>
  workers: Map<string, FakeWorker>
  workflows: Set<string>
  /** The scopes `me get` answers (what the deploy agent's key holds). */
  scopes: string[]
  /** The package's own `vibase` cannot be resolved ([[AGT1043]] D8). */
  vibaseMissing: boolean
  /** [[AGT1045]]: the live CRM database is from before migration 0011 (no `agents.reserved`): the fake keys' `hasReserved` answers false. */
  noReservedColumn: boolean
  /** [[AGT1045]] D6: every key the fake keys minted, in order (`ref` is what the audit detail would carry). */
  minted: (MintedKey & { ref: string; revoked: boolean })[]
  /** [[AGT1045]]: `git rev-parse HEAD` of the folder (default none). */
  head: string | null
  /** The account's workers.dev subdomain; `null`: it has none. */
  subdomain: string | null
  /** [[CORE1039]]: the next `wrangler deploy` uploads the Worker, then fails at its workers.dev route step (once). */
  deployFailsAtSubdomain: boolean
  /** [[CORE1039]]: how many enabling calls Cloudflare answers with 10007 ("the Worker does not exist yet") before it accepts one. */
  subdomainNotYet: number
  /** Every enabling call the fake saw, by Worker. */
  subdomainPuts: string[]
  catalog: string[]
  /** Every secret value the fake `vibase` ever answered. */
  issued: string[]
  /** Every `vibase` call that reached a server other than the folder's instance, with the argv: it must stay empty. */
  foreign: { server: string; args: string[] }[]
  /** The Cloudflare account holds the instance's own Worker. */
  instanceInAccount: boolean
  /** [[DX1015]] D11: the live server is from before migration 0010: its `agents` operations know no `automation_name`. */
  noAutomationColumn: boolean
  /** The event types this package's server publishes; the live server's are `catalog`. */
  packageCatalog: string[]
  /** [[DX1016]] 1016.17: the package's catalog is the real port's, built from the run's schema, not `packageCatalog`. */
  realPackageEvents?: boolean
  /** Every `wrangler deploy` of an automation Worker, in order. */
  uploads: Upload[]
  /** [[DX1035]] D9c: the live server is from before webhook conditions: its subscription bodies refuse `where` and `becomes`, and its records carry neither. */
  noWebhookConditions: boolean
}

export interface Injected {
  /** Answers a call instead of the fake (a failure); `undefined`: the fake answers. */
  fail?: (call: Call) => RunResult | undefined
}

export interface AutomationWorld {
  world: World
  deps: AutomationDeps
  fake: Fake
  calls: Call[]
  /** What the folder's `automations/` declares; replace or edit it between runs. */
  declarations: AutomationDeclaration[]
  builds: BuildRequest[]
  inject: Injected
  /** [[AGT1045]]: what the fake keys did, in order (`has-reserved`, `mint <ref>`, `revoke <id>`); empty over real databases. */
  keyLog: string[]
  /** [[AGT1045]]: how often a run opened the instance's database proxy and disposed it (real databases only). */
  proxy: {
    opened: number
    disposed: number /** Something the simulated world is still doing to the databases (the migrations a wrangler call applied): the next open waits for it. */
    pending: Promise<unknown>
  }
  /** [[DX1015]] D1: every file under the folder's `automations/` that is not an automation source (`*.ts`, which a test with the real reader writes itself), relative to the folder: a deploy writes none. */
  automationFiles(): string[]
  /** The ids of what an automation's deploy made, found as the deploy finds them: by the name its agent carries. */
  ids(name: string): { agent_id: string; api_key_id: string; webhook_id: string }
  /** The digest the fake build answers for an automation (default `digest-of-<name>`). */
  digests: Record<string, string>
  /** The calls that change something, as one line each. */
  writes(): string[]
  /** Forgets the calls and the output so far: the next run is read on its own. */
  reset(): void
  out(): string
  err(): string
}

const ok = (stdout: unknown): VibaseResult => ({
  status: 0,
  stdout: stdout === undefined ? '' : `${JSON.stringify(stdout)}\n`,
  stderr: '',
})
const NAME_RULE = /^[a-z][a-z0-9-]{0,39}$/
const apiFail = (code: string, message: string, status = 1): VibaseResult => ({
  status,
  stdout: '',
  stderr: `${JSON.stringify({ error: { code, message } })}\n`,
})

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}

export const agentRecordOf = (a: FakeAgent) => ({
  ...a,
  created_by: OWNER,
  created_at: AT,
  updated_at: AT,
  reserved: null,
  auth_provider: null,
  auth_subject: null,
  auth_client_id: null,
  delegated_by: null,
})
const keyRecordOf = (k: FakeKey) => ({
  id: k.id,
  agent_id: k.agent_id,
  prefix: k.value.slice(0, 8),
  last_used_at: null,
  revoked_at: k.revoked_at,
  expires_at: k.expires_at ?? null,
  created_by: OWNER,
  created_at: AT,
  updated_at: AT,
})
const webhookRecordOf = (w: FakeWebhook, older = false) => ({
  id: w.id,
  agent_id: w.agent_id,
  url: w.url,
  event_types: w.event_types,
  status: w.status,
  ...(older ? {} : { where: w.where ?? null, becomes: w.becomes ?? null }),
  created_by: OWNER,
  created_at: AT,
  updated_at: AT,
})

/** The write verbs of the two programs: what a refused or dry run must never call. */
export const isWrite = (c: Call): boolean =>
  c.tool === 'vibase'
    ? ['create', 'update', 'delete', 'revoke', 'rotate-secret'].includes(c.args[1] ?? '')
    : c.args[0] === 'deploy' ||
      c.args[0] === 'delete' ||
      (c.args[0] === 'secret' && c.args[1] !== 'list') ||
      (c.args[0] === 'workflows' && c.args[1] === 'delete')

/** A write as one short line: `agents update <id>`, `secret put VIBASE_API_KEY`, `deploy vb-auto-x-demo`. */
export function describeCall(c: Call): string {
  const a = c.args
  if (c.tool === 'vibase') {
    const id = a[2] !== undefined && !a[2].startsWith('--') ? ` ${a[2]}` : ''
    return `${a[0]} ${a[1]}${id}`
  }
  if (a[0] === 'deploy') return `deploy ${flag(a, '--name')}`
  if (a[0] === 'secret') return `secret ${a[1]} ${a[2]} ${flag(a, '--name')}`
  if (a[0] === 'workflows') return `workflows ${a[1]} ${a[2]}`
  return `${a[0]} ${a[1]}`
}

export function makeAutomations(
  declarations: AutomationDeclaration[],
  o: WorldOptions & {
    fake?: Partial<Fake>
    /** [[DX1016]]: answers the instance's own wrangler calls (the migrations, the server deploy, the instance keys); an automation's calls carry `--name` and are the fake's. */
    serverRunner?: (args: string[], env: Record<string, string>, input?: string) => RunResult
    /** [[DX1016]]: answers a fetch the automations' fake does not (the instance's `/health` and the key-less smoke). */
    fallbackFetch?: (url: string, init?: RequestInit) => Response | Promise<Response>
    /** [[AGT1045]]: the instance's two real databases (Miniflare): the deploy agent and its keys are then the real ones (`deploy-key.ts`) behind the world's `openD1`, which counts its opens and disposals in `proxy`. */
    databases?: { crm: D1Like; control: D1Like }
  } = {},
): AutomationWorld {
  const fake: Fake = {
    agents: new Map(),
    keys: new Map(),
    webhooks: new Map(),
    workers: new Map(),
    workflows: new Set(),
    scopes: [...ALL_SCOPES],
    vibaseMissing: false,
    noReservedColumn: false,
    minted: [],
    head: null,
    subdomain: SUBDOMAIN,
    deployFailsAtSubdomain: false,
    subdomainNotYet: 0,
    subdomainPuts: [],
    catalog: [...CATALOG],
    issued: [],
    foreign: [],
    instanceInAccount: true,
    noAutomationColumn: false,
    packageCatalog: [...CATALOG],
    uploads: [],
    noWebhookConditions: false,
    ...o.fake,
  }
  const calls: Call[] = []
  const builds: BuildRequest[] = []
  const inject: Injected = {}
  let counter = 0
  const newId = () => `01900000-0000-7000-8000-${String(++counter).padStart(12, '0')}`
  const secret = (prefix: string) => {
    const v = `${prefix}_SECRETVALUE${String(++counter).padStart(6, '0')}`
    fake.issued.push(v)
    return v
  }

  const vibase = (args: string[], env: Record<string, string>): VibaseResult => {
    const [resource, action] = args
    // [[AGT1045]] D8: every call names the instance and carries no profile; a call that reached another server, or that named a profile, is recorded: `foreign` must stay empty.
    const named = flag(args, '--server')
    if (named !== API_ORIGIN || args.includes('--profile')) fake.foreign.push({ server: String(named), args })
    // The credential is the minted key in the child's environment: the fake server accepts a live key of its own minting (or, over the real databases, any key of the real shape).
    const held = env.VIBASE_API_KEY
    const live = fake.minted.find((m) => m.key === held && !m.revoked && Date.parse(m.expiresAt) > world.deps.now())
    if (held === undefined || (o.databases === undefined ? live === undefined : !held.startsWith('vk_')))
      return apiFail('unauthorized', 'the API key is missing, expired or revoked', 1)
    const id = args[2] !== undefined && !args[2].startsWith('--') ? args[2] : undefined
    const body = flag(args, '--data') === undefined ? {} : JSON.parse(flag(args, '--data')!)
    const missing = (what: string) => apiFail('not_found', `${what} not found`)
    const lines = (records: unknown[]): VibaseResult => ({
      status: 0,
      stdout: records.map((r) => `${JSON.stringify(r)}\n`).join(''),
      stderr: '',
    })
    switch (`${resource} ${action}`) {
      case 'me get':
        return ok({
          principal: { id: OWNER, kind: 'user' },
          user: { id: OWNER, email: 'owner@vibase.test', name: null, email_verified: true },
          agent: null,
          client_id: null,
          memberships: [],
          active_organization: { id: OWNER, role: 'owner', scopes: fake.scopes },
        })
      case 'agents get': {
        const a = fake.agents.get(id!)
        return a ? ok(agentRecordOf(a)) : missing('agent')
      }
      case 'agents list': {
        const name = flag(args, '--name')
        const automation = flag(args, '--automation-name')
        if (automation !== undefined && fake.noAutomationColumn)
          return apiFail('usage', "Unknown option '--automation-name'", 2)
        return lines(
          [...fake.agents.values()]
            .filter((a) => name === undefined || a.name === name)
            .filter((a) =>
              automation === undefined
                ? true
                : automation === 'not.is.null'
                  ? a.automation_name !== null
                  : a.automation_name === automation,
            )
            .map(agentRecordOf),
        )
      }
      case 'agents create': {
        if (body.automation_name !== undefined && fake.noAutomationColumn)
          return apiFail('validation_error', 'automation_name is not a field of an agent')
        const marked = body.automation_name ?? null
        if (marked !== null && !NAME_RULE.test(marked))
          return apiFail('validation_error', 'automation_name is not a valid name')
        const holder = marked === null ? undefined : [...fake.agents.values()].find((a) => a.automation_name === marked)
        if (holder)
          return apiFail(
            'automation_name_exists',
            `the automation name "${marked}" is already held by agent ${holder.id}`,
          )
        const a = {
          id: newId(),
          name: body.name,
          scopes: [...new Set<string>(body.scopes)].sort(),
          disabled_at: null,
          automation_name: marked,
        }
        fake.agents.set(a.id, a)
        const r = ok(agentRecordOf(a))
        // The real CLI prints its next step on stderr after the record.
        r.stderr = `Next, give the agent a credential:\n  A headless agent: vibase api-keys create --agent-id ${a.id}\n`
        return r
      }
      case 'agents update': {
        const a = fake.agents.get(id!)
        if (!a) return missing('agent')
        if (body.name !== undefined) a.name = body.name
        if (body.scopes !== undefined) a.scopes = [...new Set<string>(body.scopes)].sort()
        if (body.disabled !== undefined) a.disabled_at = body.disabled ? AT : null
        if (body.automation_name !== undefined) {
          if (body.automation_name !== null && !NAME_RULE.test(body.automation_name))
            return apiFail('validation_error', 'automation_name is not a valid name')
          const holder = [...fake.agents.values()].find(
            (x) => x.id !== a.id && body.automation_name !== null && x.automation_name === body.automation_name,
          )
          if (holder)
            return apiFail(
              'automation_name_exists',
              `the automation name "${body.automation_name}" is already held by agent ${holder.id}`,
            )
          a.automation_name = body.automation_name
        }
        return ok({ ...agentRecordOf(a), sign_in_notice: null })
      }
      case 'api-keys get': {
        const k = fake.keys.get(id!)
        return k ? ok(keyRecordOf(k)) : missing('api_key')
      }
      case 'api-keys list': {
        const live = flag(args, '--revoked-at') === 'is.null'
        return lines(
          [...fake.keys.values()]
            .filter((k) => k.agent_id === flag(args, '--agent-id') && (!live || k.revoked_at === null))
            .map(keyRecordOf),
        )
      }
      case 'api-keys create': {
        if (!fake.agents.has(body.agent_id)) return apiFail('invalid_reference', 'a referenced record does not exist')
        const k = { id: newId(), agent_id: body.agent_id, value: secret('vbk'), revoked_at: null }
        fake.keys.set(k.id, k)
        return ok({ ...keyRecordOf(k), key: k.value })
      }
      case 'api-keys revoke': {
        const k = fake.keys.get(id!)
        if (!k) return missing('api_key')
        k.revoked_at ??= AT
        return ok(keyRecordOf(k))
      }
      case 'webhooks get': {
        const w = fake.webhooks.get(id!)
        return w && !w.deleted ? ok(webhookRecordOf(w, fake.noWebhookConditions)) : missing('webhook')
      }
      case 'webhooks list':
        return lines(
          [...fake.webhooks.values()]
            .filter((w) => !w.deleted && w.agent_id === flag(args, '--agent-id'))
            .map((w) => webhookRecordOf(w, fake.noWebhookConditions)),
        )
      case 'webhooks create': {
        if (body.agent_id === undefined)
          return apiFail('validation_error', 'agent_id is required: a subscription belongs to an agent')
        const a = fake.agents.get(body.agent_id)
        if (!a || a.disabled_at !== null) return apiFail('invalid_reference', 'a referenced record does not exist')
        const bad = checkTypes(a, body.event_types)
        if (bad) return bad
        const refused = refuseConditions(body)
        if (refused) return refused
        const w: FakeWebhook = {
          id: newId(),
          agent_id: a.id,
          url: body.url,
          event_types: [...new Set<string>(body.event_types)],
          status: 'active',
          secret: secret('whsec'),
          deleted: false,
          where: body.where ?? null,
          becomes: body.becomes ?? null,
        }
        fake.webhooks.set(w.id, w)
        return ok({ ...webhookRecordOf(w, fake.noWebhookConditions), secret: w.secret })
      }
      case 'webhooks update': {
        const w = fake.webhooks.get(id!)
        if (!w || w.deleted) return missing('webhook')
        if (body.event_types !== undefined) {
          const bad = checkTypes(fake.agents.get(w.agent_id)!, body.event_types)
          if (bad) return bad
          w.event_types = body.event_types
        }
        const refused = refuseConditions(body)
        if (refused) return refused
        if (body.url !== undefined) w.url = body.url
        if (body.status !== undefined) w.status = body.status
        // The server stores what it is given; null clears a key, an absent key leaves it (API1032 D3, 1032.17).
        if (body.where !== undefined) w.where = body.where
        if (body.becomes !== undefined) w.becomes = body.becomes
        return ok(webhookRecordOf(w, fake.noWebhookConditions))
      }
      case 'webhooks delete': {
        const w = fake.webhooks.get(id!)
        if (!w || w.deleted) return missing('webhook')
        w.deleted = true
        return ok(undefined)
      }
      case 'webhooks rotate-secret': {
        const w = fake.webhooks.get(id!)
        if (!w || w.deleted) return missing('webhook')
        w.secret = secret('whsec')
        return ok({ secret: w.secret, previous_valid_until: AT })
      }
      default:
        return apiFail('usage', `unknown command "${args.join(' ')}"`, 2)
    }
  }
  /** [[DX1035]] D9c: a server from before conditions refuses the keys, as its strict body does. */
  function refuseConditions(body: Record<string, unknown>): VibaseResult | null {
    if (!fake.noWebhookConditions) return null
    const key = ['where', 'becomes'].find((k) => k in body)
    return key === undefined ? null : apiFail('validation_error', `Unrecognized key: "${key}"`)
  }
  /** The server's rule, reduced to what these tests need: a type is in the catalog, and the agent reads its resource. */
  function checkTypes(agent: FakeAgent, types: string[]): VibaseResult | null {
    for (const t of types) {
      if (!fake.catalog.includes(t)) return apiFail('unknown_event_type', `unknown event type ${t}`)
      if (!agent.scopes.includes(`${t.split('.')[0]}s:read`))
        return apiFail('event_type_not_readable', `the agent cannot read ${t} events`)
    }
    return null
  }

  /** [[AGT1045]]: the deploy agent and its keys, in memory: what `deploy-key.ts` does over the real databases (its own suite proves that), recorded so a suite can say what a run minted and revoked. */
  const keyLog: string[] = []
  let deployAgent: string | null = null
  const fakeKeys: DeployKeys = {
    hasReserved: async () => {
      keyLog.push('has-reserved')
      return !fake.noReservedColumn
    },
    mint: async (ref) => {
      deployAgent ??= newId()
      const m: MintedKey = {
        id: newId(),
        key: `vk_MINTEDVALUE${String(++counter).padStart(6, '0')}`,
        prefix: 'vk_MINTED',
        agentId: deployAgent,
        actorId: OWNER,
        expiresAt: new Date(world.deps.now() + 30 * 60_000).toISOString(),
      }
      fake.minted.push({ ...m, ref, revoked: false })
      keyLog.push(`mint ${ref}`)
      return m
    },
    revoke: async (m) => {
      const found = fake.minted.find((x) => x.id === m.id)
      if (found) found.revoked = true
      keyLog.push(`revoke ${m.id}`)
    },
  }

  const wrangler = (args: string[], input: string | undefined): RunResult => {
    const done = { status: 0, stdout: 'done', stderr: '' }
    const gone = { status: 1, stdout: '', stderr: 'workers.api.error.script_not_found [code: 10007]' }
    const name = flag(args, '--name')!
    if (args[0] === 'deploy') {
      const w: FakeWorker = fake.workers.get(name) ?? { secrets: new Map(), vars: {} }
      // A deploy replaces the plain vars with the ones it carries (as wrangler does); the secrets stay.
      w.vars = {}
      args.forEach((a, i) => {
        if (a !== '--var') return
        const v = args[i + 1]!
        w.vars[v.slice(0, v.indexOf(':'))] = v.slice(v.indexOf(':') + 1)
      })
      const configPath = flag(args, '-c')
      let config: Record<string, unknown> | null = null
      let bundle: string | null = null
      if (configPath !== undefined && existsSync(configPath)) {
        config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
        const main = typeof config.main === 'string' ? join(dirname(configPath), config.main) : null
        if (main !== null && existsSync(main)) bundle = readFileSync(main, 'utf8')
      }
      fake.uploads.push({ worker: name, args, vars: { ...w.vars }, config, bundle })
      fake.workers.set(name, w)
      fake.workflows.add(name)
      if (fake.deployFailsAtSubdomain) {
        fake.deployFailsAtSubdomain = false
        w.subdomain = false
        return { status: 1, stdout: '', stderr: 'workers.api.error.script_not_found [code: 10007] on /subdomain' }
      }
      w.subdomain = true
      return done
    }
    if (args[0] === 'secret') {
      const w = fake.workers.get(name)
      if (!w) return gone
      if (args[1] === 'put') w.secrets.set(args[2]!, input ?? '')
      else if (args[1] === 'delete') w.secrets.delete(args[2]!)
      return done
    }
    if (args[0] === 'workflows' && args[1] === 'delete')
      return fake.workflows.delete(args[2]!) ? done : { status: 1, stdout: '', stderr: 'Workflow not found' }
    if (args[0] === 'delete') return fake.workers.delete(args[1]!) ? done : gone
    return { status: 1, stdout: '', stderr: `unknown wrangler command ${args.join(' ')}` }
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const proxy: { opened: number; disposed: number; pending: Promise<unknown> } = {
    opened: 0,
    disposed: 0,
    pending: Promise.resolve(),
  }
  const world = makeWorld({
    settings: validSettings({ env: 'demo' }),
    ...o,
    ...(o.databases
      ? {
          openD1: async () => {
            await proxy.pending
            proxy.opened++
            return {
              d1: o.databases!.crm,
              control: o.databases!.control,
              dispose: async () => void proxy.disposed++,
            }
          },
        }
      : {}),
    ...(o.serverRunner ? { runner: o.serverRunner } : {}),
    ownSettings: true,
    fetch: (url, init) => {
      const u = new URL(url)
      if (u.href === `${API_ORIGIN}/api/v1/openapi.json`)
        return json(200, { openapi: '3.1.0', webhooks: Object.fromEntries(fake.catalog.map((t) => [t, {}])) })
      const cf = `/client/v4/accounts/${ACCOUNT}/`
      if (u.host === 'api.cloudflare.com' && u.pathname.startsWith(cf)) {
        const path = u.pathname.slice(cf.length)
        if (path === 'workers/subdomain')
          return fake.subdomain === null
            ? json(404, { success: false, errors: [] })
            : json(200, { success: true, result: { subdomain: fake.subdomain } })
        const route = /^workers\/scripts\/([^/]+)\/subdomain$/.exec(path)?.[1]
        if (route !== undefined) {
          const w = fake.workers.get(route)
          if (!w) return json(404, { success: false, errors: [{ code: 10007 }] })
          if (init?.method === 'POST') {
            fake.subdomainPuts.push(route)
            if (fake.subdomainNotYet > 0) {
              fake.subdomainNotYet--
              return json(404, { success: false, errors: [{ code: 10007 }] })
            }
            w.subdomain = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled
          }
          return json(200, { success: true, result: { enabled: w.subdomain !== false } })
        }
        const script = /^workers\/scripts\/([^/]+)\/settings$/.exec(path)?.[1]
        if (script !== undefined && script === validSettings().worker && fake.instanceInAccount)
          return json(200, { success: true, result: { bindings: [] } })
        if (script !== undefined) {
          const w = fake.workers.get(script)
          if (!w) return json(404, { success: false, errors: [{ code: 10007 }] })
          return json(200, {
            success: true,
            result: {
              bindings: [
                ...[...w.secrets.keys()].map((name) => ({ type: 'secret_text', name })),
                ...Object.entries(w.vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
              ],
            },
          })
        }
        const workflow = /^workflows\/([^/]+)$/.exec(path)?.[1]
        if (workflow !== undefined)
          return fake.workflows.has(workflow)
            ? json(200, { success: true, result: { name: workflow } })
            : json(404, { success: false, result: null, errors: [{ code: 10200, message: 'not found' }] })
      }
      if (o.fallbackFetch) return o.fallbackFetch(url, init)
      throw new Error(`unexpected fetch ${url}`)
    },
  })

  const configDir = mkTmp('dx992-build-')
  const w: AutomationWorld = {
    world,
    fake,
    calls,
    declarations,
    builds,
    inject,
    keyLog,
    proxy,
    digests: {},
    deps: {
      ...world.deps,
      runVibase: (args, opts) => {
        const call: Call = { tool: 'vibase', args, env: opts.env, cwd: opts.cwd }
        calls.push(call)
        if (fake.vibaseMissing) return { status: null, stdout: '', stderr: '', missing: true }
        return inject.fail?.(call) ?? vibase(args, opts.env)
      },
      openDeployKeys: (k) => (o.databases ? deployKeys(world.deps, k) : fakeKeys),
      gitHead: () => fake.head,
      runWrangler: (args, opts) => {
        if (o.serverRunner && !args.includes('--name') && ['d1', 'deploy', 'secret'].includes(args[0]!)) {
          // The instance's own call: recorded by the world, answered by the server simulation.
          return world.deps.runWrangler(args, opts)
        }
        const call: Call = { tool: 'wrangler', args, input: opts.input, env: opts.env, cwd: opts.cwd }
        calls.push(call)
        return inject.fail?.(call) ?? wrangler(args, opts.input)
      },
      fileNames: () => w.declarations.map((d) => d.name),
      packageEventTypes: (schema) =>
        fake.realPackageEvents ? automationDeps({} as InstanceDeps).packageEventTypes(schema) : fake.packageCatalog,
      declarations: async (_dir, names) => ({
        declarations: names.length === 0 ? w.declarations : w.declarations.filter((d) => names.includes(d.name)),
        files: w.declarations.map((d) => d.name),
      }),
      buildWorker: async (request) => {
        builds.push(request)
        const dir = mkdtempSync(join(configDir, `${request.name}-`))
        const configPath = join(dir, 'upload.jsonc')
        writeFileSync(configPath, JSON.stringify({ name: request.worker }))
        return { configPath, digest: w.digests[request.name] ?? `digest-of-${request.name}` }
      },
    },
    automationFiles: () => {
      const root = join(world.folder, 'automations')
      const walk = (dir: string): string[] =>
        !existsSync(dir)
          ? []
          : readdirSync(dir).flatMap((f) =>
              statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [relative(world.folder, join(dir, f))],
            )
      return walk(root)
        .filter((f) => !f.endsWith('.ts'))
        .sort()
    },
    ids: (name) => {
      const agent = [...fake.agents.values()].find((a) => a.automation_name === name)
      if (!agent) throw new Error(`no agent carries the automation name ${name}`)
      const key = [...fake.keys.values()].find((k) => k.agent_id === agent.id && k.revoked_at === null)
      const hook = [...fake.webhooks.values()].find((h) => h.agent_id === agent.id && !h.deleted)
      return { agent_id: agent.id, api_key_id: key?.id ?? '', webhook_id: hook?.id ?? '' }
    },
    writes: () => calls.filter(isWrite).map(describeCall),
    reset: () => {
      calls.length = 0
      builds.length = 0
      keyLog.length = 0
      world.out.length = 0
      world.err.length = 0
      world.asked.length = 0
    },
    out: () => world.out.join('\n'),
    err: () => world.err.join('\n'),
  }
  return w
}

export const lead = (over: Partial<AutomationDeclaration> = {}): AutomationDeclaration => ({
  name: 'lead-followup',
  on: ['interaction.created'],
  scopes: ['contacts:read', 'events:read', 'interactions:read', 'messages:write'],
  ...over,
})
