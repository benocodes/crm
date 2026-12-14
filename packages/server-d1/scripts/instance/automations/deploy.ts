// `automations deploy` ([[DX992]] D6 to D9, [[DX1015]] D4 to D8): the preflight over every automation, the plan, one question, then each automation in the
// order that sends nothing to a Worker that is not there. Everything is found by the automation's name, so running it again resumes.
import { dirname } from 'node:path'
import { AUTOMATION_NAME_PATTERN, openApiPath } from '@vibase/api'
import { readSubdomain, WORKERS_DEV_SUFFIX } from '../../setup/host.js'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import { InstanceRefusal } from '../types.js'
import { findParts, removeLines, removeParts } from './remove.js'
import { HOOK_SECRET, KEY_SECRET, orphanLines, planAutomation, planLines, workerName, type Plan } from './plan.js'
import type { AutomationDeclaration, AutomationDeps } from './ports.js'
import { checkAccount, checkLogin, openSession, type Session } from './session.js'
import type { Progress } from './progress.js'

/**
 * [[DX992]] D15: the scope an agent needs for its subscription to be delivered to. Held here as a string, and a test holds it equal to `@vibase/api`'s own
 * `WEBHOOK_DELIVERY_SCOPE_STRING`, which the dispatcher reads.
 */
export const DELIVERY_SCOPE = 'events:read'
/** A Worker served on workers.dev is a DNS label. */
const MAX_WORKER_NAME = 63

export interface DeployOptions {
  names: string[]
  /** [[DX1015]] D8: remove the orphans (agents that carry an automation name no file has) after everything else. */
  prune: boolean
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

export { workerName }

function select(read: AutomationDeclaration[], files: string[], names: string[], env: string): AutomationDeclaration[] {
  const unknown = names.filter((n) => !files.includes(n))
  if (unknown.length > 0) throw new InstanceRefusal(`there is no automation ${unknown.join(', ')} in automations/`)
  const chosen = names.length === 0 ? read : read.filter((a) => names.includes(a.name))
  for (const a of chosen) {
    if (!AUTOMATION_NAME_PATTERN.test(a.name))
      throw new InstanceRefusal(
        `automations/${a.name}.ts: an automation's name must match ${AUTOMATION_NAME_PATTERN.source} (lower-case letters, digits and dashes, starting with a letter, at most 40)`,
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
  // D8: pruning is about the whole folder, so it is refused beside names, before anything is read or called.
  if (o.prune && o.names.length > 0)
    throw new InstanceRefusal(
      `--prune removes what has no automation file, which only a deploy of the whole folder can tell: run vibase-server automations deploy --prune without a name`,
    )
  const s = openSession(o.secretsFile, deps)
  progress.redact = s.redact
  const { declarations: read, files } = await deps.declarations(s.folder.dir, o.names)
  const chosen = select(read, files, o.names, s.settings.env)
  checkLogin(s)
  await checkAccount(s)
  if (chosen.length > 0) await checkCatalog(s, chosen)
  const subdomain = chosen.length > 0 ? await accountSubdomain(s) : ''
  const plans: Plan[] = []
  for (const declared of chosen) {
    const worker = workerName(declared.name, s.settings.env)
    plans.push(
      await planAutomation(s, { declared, worker, url: `https://${worker}.${subdomain}${WORKERS_DEV_SUFFIX}/` }),
    )
  }
  // D8: an agent that carries an automation name no file has. The plan always says so; only --prune acts on it.
  const orphans = s.vibase.automationAgents().filter((a) => !files.includes(a.automation_name!))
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
  for (const line of orphanLines(orphans, o.prune)) deps.out(line)
  const pruning = o.prune && orphans.length > 0
  if (plans.length === 0 && !pruning) {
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
    const done = apply(s, p, builds.get(p)!, progress)
    if (done.length > 0) changed.push(`  ${p.declared.name}: ${done.join(', ')}`)
  }
  // D8: after every create and update, so a run that stopped earlier has removed nothing.
  if (pruning)
    for (const orphan of orphans) {
      const parts = await findParts(s, orphan.automation_name!)
      deps.out(`remove ${orphan.automation_name}`)
      for (const line of removeLines(parts)) deps.out(line)
      await removeParts(s, deps, progress, parts)
      changed.push(`  ${orphan.automation_name}: removed`)
    }
  if (changed.length === 0)
    deps.out(`changed: nothing (${plans.length === 1 ? 'the Worker was' : 'the Workers were'} uploaded again)`)
  else {
    deps.out('changed:')
    for (const line of changed) deps.out(line)
  }
  if (plans.length > 0) deps.out(`deployed ${plans.map((p) => p.declared.name).join(', ')}`)
}

/** D8's order: the agent, its key, the Worker, the key secret, the subscription last, then its secret. Returns what changed. */
function apply(s: Session, p: Plan, configPath: string, progress: Progress): string[] {
  const { name } = p.declared
  const changed: string[] = []
  const step = (what: string) => progress.begin(name, what)
  const wrangler = (args: string[], input?: string) =>
    s.wrangler([...args, '--name', p.worker, '-c', configPath], {
      cwd: dirname(configPath),
      ...(input === undefined ? {} : { input }),
    })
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
  if (agentId === null) {
    step('create the agent')
    // [[DX1015]] D4: made with its marker in the same call, so the next run finds it by name.
    agentId = s.vibase.createAgent({ name, scopes: p.declared.scopes, automation_name: name }).id
    changed.push('agent created')
  } else if (p.agent.changes.length > 0) {
    step('update the agent')
    s.vibase.updateAgent(agentId, p.agent.patch)
    changed.push(`agent updated (${p.agent.changes.join(', ')})`)
  }

  let key: string | null = null
  if (p.key.action !== 'keep') {
    for (const id of p.key.revoke) {
      step('revoke the old key')
      s.vibase.revokeKey(id)
    }
    if (p.holds.key) drop(KEY_SECRET)
    step('issue the key')
    const issued = s.vibase.createKey(agentId)
    s.mask(issued.key)
    key = issued.key
    changed.push(p.key.action === 'issue' ? 'key issued' : 'key replaced')
  }

  step('deploy the Worker')
  wrangler(['deploy', '--var', `VIBASE_URL:${s.origin}`])
  if (!p.workerExists) changed.push('Worker created')
  if (key !== null) put(KEY_SECRET, key)

  const sub = p.subscription
  for (const id of sub.delete) {
    step('delete the extra subscription')
    s.vibase.deleteWebhook(id)
    changed.push(`subscription ${id} deleted`)
  }
  let hookSecret: string | null = null
  if (sub.action === 'create') {
    if (p.holds.hook) drop(HOOK_SECRET)
    step('create the subscription')
    const made = s.vibase.createWebhook({ agent_id: agentId, url: p.url, event_types: p.declared.on })
    s.mask(made.secret)
    hookSecret = made.secret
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
