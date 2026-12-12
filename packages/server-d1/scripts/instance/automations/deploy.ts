// `automations deploy` ([[DX992]] D6 to D9): the preflight over every automation, the plan, one question, then each automation in the order that
// sends nothing to a Worker that is not there. The state file is written after each record is made, so running it again resumes.
import { dirname } from 'node:path'
import { openApiPath } from '@vibase/api'
import { readSubdomain, WORKERS_DEV_SUFFIX } from '../../setup/host.js'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import { InstanceRefusal } from '../types.js'
import { HOOK_SECRET, KEY_SECRET, planAutomation, planLines, type Plan } from './plan.js'
import type { AutomationDeclaration, AutomationDeps } from './ports.js'
import { checkAccount, checkLogin, openSession, type Session } from './session.js'
import { readState, STATE_FILE, writeState, type State, type StateEntry } from './state.js'
import type { Progress } from './progress.js'

/** D4. */
const NAME = /^[a-z][a-z0-9-]{0,39}$/
/**
 * [[DX992]] D15: the scope an agent needs for its subscription to be delivered to. Held here as a string, and a test holds it equal to `@vibase/api`'s own
 * `WEBHOOK_DELIVERY_SCOPE_STRING`, which the dispatcher reads.
 */
export const DELIVERY_SCOPE = 'events:read'
/** A Worker served on workers.dev is a DNS label. */
const MAX_WORKER_NAME = 63

export interface DeployOptions {
  names: string[]
  adopt?: string
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

export const workerName = (automation: string, env: string): string => `vb-auto-${automation}-${env}`

function select(read: AutomationDeclaration[], files: string[], names: string[], env: string): AutomationDeclaration[] {
  const unknown = names.filter((n) => !files.includes(n))
  if (unknown.length > 0) throw new InstanceRefusal(`there is no automation ${unknown.join(', ')} in automations/`)
  const chosen = names.length === 0 ? read : read.filter((a) => names.includes(a.name))
  for (const a of chosen) {
    if (!NAME.test(a.name))
      throw new InstanceRefusal(
        `automations/${a.name}.ts: an automation's name must match ${NAME.source} (lower-case letters, digits and dashes, starting with a letter, at most 40)`,
      )
    const worker = workerName(a.name, env)
    if (worker.length > MAX_WORKER_NAME)
      throw new InstanceRefusal(
        `${a.name}: its Worker would be named ${worker}, longer than the ${MAX_WORKER_NAME} characters workers.dev allows: shorten the file's name`,
      )
    if (a.on.length === 0) throw new InstanceRefusal(`${a.name}: it names no event type in \`on\``)
    if (!a.scopes.includes(DELIVERY_SCOPE))
      throw new InstanceRefusal(
        `${a.name}: its scopes lack ${DELIVERY_SCOPE}: Vibase delivers no event to an agent without it, so the automation would never run. Add '${DELIVERY_SCOPE}' to scopes in automations/${a.name}.ts (a deploy never adds a scope itself)`,
      )
  }
  return chosen
}

/** D8: every `on` type is in the catalog the instance publishes. Whether the agent can read it is the server's to say, when the subscription is made. */
async function checkCatalog(s: Session, chosen: AutomationDeclaration[]): Promise<void> {
  const url = `${s.origin}${openApiPath('api')}`
  let catalog: unknown
  try {
    const res = await s.deps.fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    catalog = ((await res.json()) as { webhooks?: unknown }).webhooks
  } catch (e) {
    throw new InstanceRefusal(`cannot read the event catalog at ${url}: ${e instanceof Error ? e.message : 'failed'}`)
  }
  const types = Object.keys((catalog ?? {}) as object)
  if (types.length === 0)
    throw new InstanceRefusal(`${url} lists no events: upgrade the instance (vibase-server upgrade)`)
  for (const a of chosen) {
    const unknown = a.on.filter((t) => !types.includes(t))
    if (unknown.length > 0)
      throw new InstanceRefusal(
        `${a.name}: the instance has no event type ${unknown.join(', ')} (see ${url}, "webhooks")`,
      )
  }
}

async function accountSubdomain(s: Session): Promise<string> {
  const read = await readSubdomain(s.creds, s.deps.fetch)
  if (read.kind === 'none')
    throw new InstanceRefusal(
      'this Cloudflare account has no workers.dev subdomain: register one in the dashboard (Workers & Pages > Overview > Account details > Subdomain)',
    )
  return read.subdomain
}

export async function deploy(o: DeployOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  const s = openSession(o.secretsFile, deps)
  progress.redact = s.redact
  const { declarations: read, files } = await deps.declarations(s.folder.dir, o.names)
  if (o.adopt !== undefined && o.names.length !== 1)
    throw new InstanceRefusal(
      '--adopt needs exactly one automation: vibase-server automations deploy <name> --adopt <agent-id>',
    )
  const chosen = select(read, files, o.names, s.settings.env)
  const state = readState(s.folder.dir)
  checkLogin(s)
  await checkAccount(s)
  await checkCatalog(s, chosen)
  const subdomain = chosen.length > 0 ? await accountSubdomain(s) : ''
  const plans: Plan[] = []
  for (const declared of chosen) {
    const worker = workerName(declared.name, s.settings.env)
    plans.push(
      await planAutomation(s, {
        declared,
        worker,
        url: `https://${worker}.${subdomain}${WORKERS_DEV_SUFFIX}/`,
        entry: state[declared.name] ?? null,
        adopt: o.adopt,
      }),
    )
  }
  // The builds are made before the first write, so a folder that cannot be built changes nothing.
  const builds = new Map<Plan, string>()
  for (const p of plans) {
    const built = await deps.buildWorker({
      folderDir: s.folder.dir,
      name: p.declared.name,
      worker: p.worker,
      vibaseUrl: s.origin,
    })
    builds.set(p, built.configPath)
  }

  for (const p of plans) for (const line of planLines(p)) deps.out(line)
  // D10: deploy never removes anything; it says what has no file.
  for (const name of Object.keys(state))
    if (!files.includes(name))
      deps.out(
        `${name}: recorded in ${STATE_FILE} but there is no automation file; it is left as it is (remove it with vibase-server automations remove ${name})`,
      )
  if (plans.length === 0) {
    deps.out('no automations to deploy')
    return
  }
  if (o.dryRun) {
    deps.out('dry run: nothing was changed')
    return
  }
  if (!(await confirmProceed(deps, o.yes))) {
    deps.out(ABORT_LINE)
    return
  }

  const changed: string[] = []
  for (const p of plans) {
    const done = apply(s, p, builds.get(p)!, state, progress)
    if (done.length > 0) changed.push(`  ${p.declared.name}: ${done.join(', ')}`)
  }
  if (changed.length === 0)
    deps.out(`changed: nothing (${plans.length === 1 ? 'the Worker was' : 'the Workers were'} uploaded again)`)
  else {
    deps.out('changed:')
    for (const line of changed) deps.out(line)
  }
  deps.out(`deployed ${plans.map((p) => p.declared.name).join(', ')}`)
  if (changed.length > 0) deps.out(`commit ${STATE_FILE} if it changed`)
}

/** D8's order: the agent, its key, the Worker, the key secret, the subscription last, then its secret. Returns what changed. */
function apply(s: Session, p: Plan, configPath: string, state: State, progress: Progress): string[] {
  const { name } = p.declared
  const changed: string[] = []
  const step = (what: string) => progress.begin(name, what)
  const wrangler = (args: string[], input?: string) =>
    s.wrangler([...args, '--name', p.worker, '-c', configPath], {
      cwd: dirname(configPath),
      ...(input === undefined ? {} : { input }),
    })
  let entry: StateEntry | null = null
  const record = (next: Partial<StateEntry>) => {
    entry = { ...(entry as StateEntry), ...next }
    state[name] = entry
    writeState(s.folder.dir, state)
  }
  /** The one way a secret leaves this process: on wrangler's stdin. */
  const put = (secret: string, value: string) => {
    step(`put ${secret}`)
    wrangler(['secret', 'put', secret], value)
    changed.push(`${secret} put`)
  }
  /**
   * Before Vibase makes a new value, the Worker's old one is removed: a run that stops before the put then leaves the secret missing, which the
   * next run repairs, instead of an old value that looks present.
   */
  const drop = (secret: string) => {
    step(`delete the old ${secret}`)
    wrangler(['secret', 'delete', secret])
  }

  let agentId = p.agent.id
  step(`write ${STATE_FILE}`)
  if (agentId !== null) {
    entry = {
      ...(p.entry ?? { agent_id: agentId }),
      worker: p.worker,
      url: p.url,
      ...(p.adopted && p.subscription.id ? { webhook_id: p.subscription.id } : {}),
    }
    record({})
    if (p.adopted) changed.push('agent adopted')
  }
  if (agentId === null) {
    step('create the agent')
    agentId = s.vibase.createAgent({ name, scopes: p.declared.scopes }).id
    entry = { agent_id: agentId, worker: p.worker, url: p.url }
    record({})
    changed.push('agent created')
  } else if (p.agent.changes.length > 0) {
    step('update the agent')
    s.vibase.updateAgent(agentId, p.agent.patch)
    changed.push(`agent updated (${p.agent.changes.join(', ')})`)
  }

  let key: string | null = null
  if (p.key.action !== 'keep') {
    if (p.key.revoke !== null) {
      step('revoke the old key')
      s.vibase.revokeKey(p.key.revoke)
    }
    if (p.holds.key) drop(KEY_SECRET)
    step('issue the key')
    const issued = s.vibase.createKey(agentId)
    s.mask(issued.key)
    key = issued.key
    record({ api_key_id: issued.id })
    changed.push(p.key.action === 'issue' ? 'key issued' : 'key replaced')
  }

  step('deploy the Worker')
  wrangler(['deploy', '--var', `VIBASE_URL:${s.origin}`])
  if (!p.workerExists) changed.push('Worker created')
  if (key !== null) put(KEY_SECRET, key)

  const sub = p.subscription
  let hookSecret: string | null = null
  if (sub.action === 'create') {
    if (p.holds.hook) drop(HOOK_SECRET)
    step('create the subscription')
    const made = s.vibase.createWebhook({ agent_id: agentId, url: p.url, event_types: p.declared.on })
    s.mask(made.secret)
    hookSecret = made.secret
    record({ webhook_id: made.id })
    changed.push('subscription created')
  } else if (sub.action === 'update') {
    step('update the subscription')
    s.vibase.updateWebhook(sub.id!, sub.patch)
    changed.push(`subscription updated (${sub.changes.join(', ')})`)
  }
  if (sub.rotate) {
    if (p.holds.hook) drop(HOOK_SECRET)
    step('rotate the webhook secret')
    hookSecret = s.vibase.rotateSecret(sub.id!)
    s.mask(hookSecret)
    changed.push('webhook secret rotated')
  }
  if (hookSecret !== null) put(HOOK_SECRET, hookSecret)
  return changed
}
