// `automations deploy` ([[DX992]] D6 to D9, [[DX1015]] D4 to D8): the preflight over every automation, the plan, one question, then each automation in the
// order that sends nothing to a Worker that is not there. Everything is found by the automation's name, so running it again resumes.
import { dirname } from 'node:path'
import { AUTOMATION_NAME_PATTERN, openApiPath } from '@vibase/api'
import { readSubdomain, WORKERS_DEV_SUFFIX } from '../../setup/host.js'
import { enableWorkerRoute } from './cloudflare.js'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import type { SchemaFileRun } from '../schema-file.js'
import { InstanceRefusal } from '../types.js'
import { findParts, removeLines, removeParts } from './remove.js'
import {
  DIGEST_VAR,
  HOOK_SECRET,
  KEY_SECRET,
  isIdle,
  orphanLines,
  planAutomation,
  planLines,
  workerName,
  type Plan,
} from './plan.js'
import type { AutomationDeclaration, AutomationDeps } from './ports.js'
import {
  acquireKey,
  checkAccount,
  dryRunKeyLine,
  openSession,
  readKeyLine,
  type Session,
  type SessionInstance,
} from './session.js'
import type { Progress } from './progress.js'
import { lacksAutomationFilter, type Agent } from './vibase-cli.js'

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

/**
 * D8: every `on` type is in a catalog. A run that deploys the server checks the package's own ([[DX1015]] D11): the live server's is about to be replaced and may lack
 * the type; any other run asks the live server, which is the one that will be asked to make the subscription. Whether the agent can read the type is the server's to say.
 */
async function checkCatalog(
  s: Session,
  chosen: AutomationDeclaration[],
  fromPackage: boolean,
  schema: SchemaFileRun | null,
): Promise<void> {
  const url = `${s.origin}${openApiPath('api')}`
  let types: string[]
  if (fromPackage) types = s.deps.packageEventTypes(schema)
  else {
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
    types = Object.keys((catalog ?? {}) as object)
    if (types.length === 0)
      throw new InstanceRefusal(`${url} lists no events: upgrade the instance (vibase-server upgrade)`)
  }
  const where = fromPackage ? "this package's catalog" : `${url}, "webhooks"`
  for (const a of chosen) {
    const unknown = a.on.filter((t) => !types.includes(t))
    if (unknown.length > 0)
      throw new InstanceRefusal(`${a.name}: the instance has no event type ${unknown.join(', ')} (see ${where})`)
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

export interface PrepareOptions {
  names: string[]
  prune: boolean
  secretsFile?: string
  /** The run deploys the server too ([[DX1015]] D10, D11): the event types are checked against the package's catalog, and a server that lacks `automation_name` is planned for. */
  deploysServer: boolean
  /** The schema file the run attaches (the `--schema` override, else the folder's): its objects' events are in the package's catalog (1016.17). */
  schema?: SchemaFileRun | null
  /** [[OPS1044]] D2, D4: the instance `deploy` already read (a clone's record is in memory, a build's credentials come from the environment): no folder, settings or secrets file is read again. */
  instance?: SessionInstance
  /** [[OPS1044]] D6: the run is a Workers Build: the key's ref names the commit in full. */
  build?: boolean
}

/** What the read-only half of a deploy found: everything the plan prints and the run needs. Making it changes nothing. */
export interface Prepared {
  s: Session
  plans: Plan[]
  /** The agents that carry an automation name no file has. */
  orphans: Agent[]
  prune: boolean
  /** The config each plan's upload is made from. */
  builds: Map<Plan, string>
  /** [[DX1015]] D11: the live server does not know `automation_name`, so every file is a first deploy and there is nothing to prune. */
  columnAbsent: boolean
  /** Nothing to write: every automation is idle and nothing is pruned (1016.2). */
  idle: boolean
  /** [[AGT1045]] D9: this preparation minted the run's key (so a dry run says so). The caller revokes it, `release`, whatever the outcome. */
  keyed: boolean
  /** Revokes the run's key and is safe to call again or with no key. */
  release(): Promise<void>
}

/**
 * The preflight over every automation ([[DX992]] D8, [[DX1015]] D10): the folder's declarations, the login, the account, the catalog, the builds and the plans. Every
 * refusal is here, before any change, and a failure of a read is made a refusal by the caller.
 */
export async function prepare(o: PrepareOptions, deps: AutomationDeps, progress: Progress): Promise<Prepared> {
  // D8: pruning is about the whole folder, so it is refused beside names, before anything is read or called.
  if (o.prune && o.names.length > 0)
    throw new InstanceRefusal(
      `--prune removes what has no automation file, which only a deploy of the whole folder can tell: run vibase-server automations deploy --prune without a name`,
    )
  const s = openSession(o.secretsFile, deps, o.instance, o.build === true)
  progress.redact = s.redact
  try {
    return await prepareWith(s, o, deps)
  } catch (e) {
    // A refusal or failure after the mint: the key dies with the run.
    await s.release()
    throw e
  }
}

async function prepareWith(s: Session, o: PrepareOptions, deps: AutomationDeps): Promise<Prepared> {
  const { declarations: read, files } = await deps.declarations(s.folder.dir, o.names)
  const chosen = select(read, files, o.names, s.settings.env)
  await checkAccount(s)
  if (chosen.length > 0) await checkCatalog(s, chosen, o.deploysServer, o.schema ?? null)
  const subdomain = chosen.length > 0 ? await accountSubdomain(s) : ''
  // The builds are made before the first write, so a folder that cannot be built changes nothing; each plan needs its build's digest.
  const built = new Map<string, { configPath: string; digest: string }>()
  for (const declared of chosen)
    built.set(
      declared.name,
      await deps.buildWorker({
        folderDir: s.folder.dir,
        name: declared.name,
        worker: workerName(declared.name, s.settings.env),
        vibaseUrl: s.origin,
      }),
    )
  // [[AGT1045]] D9: only a run that reconciles automations (a file, or `--prune`) needs the deploy agent's key.
  const needsKey = files.length > 0 || o.prune
  let marked: Agent[] = []
  let columnAbsent = false
  let keyed = false
  if (needsKey) {
    keyed = await acquireKey(s, { deploysServer: o.deploysServer })
    columnAbsent = !keyed
  }
  // D8: every agent that carries an automation name. D11: a run that deploys the server may be reading one that does not know the filter; only its answer says so (the key's scopes are proven above by `me get`).
  if (keyed) {
    try {
      marked = s.vibase.automationAgents()
    } catch (e) {
      if (!(o.deploysServer && lacksAutomationFilter(e))) throw e
      columnAbsent = true
    }
  }
  const plans: Plan[] = []
  const builds = new Map<Plan, string>()
  for (const declared of chosen) {
    const worker = workerName(declared.name, s.settings.env)
    const b = built.get(declared.name)!
    const plan = await planAutomation(s, {
      declared,
      worker,
      url: `https://${worker}.${subdomain}${WORKERS_DEV_SUFFIX}/`,
      digest: b.digest,
      columnAbsent,
    })
    plans.push(plan)
    builds.set(plan, b.configPath)
  }
  const orphans = marked.filter((a) => !files.includes(a.automation_name!))
  const pruning = o.prune && orphans.length > 0
  return {
    s,
    plans,
    orphans,
    prune: o.prune,
    builds,
    columnAbsent,
    idle: !columnAbsent && !pruning && plans.every(isIdle),
    keyed,
    release: () => s.release(),
  }
}

/** The plan's lines: each automation, then the orphans. */
export function sectionLines(p: Prepared): string[] {
  return [
    ...(p.columnAbsent
      ? [
          `the automations are planned after the migrations: the instance's server has no deploy agent yet (this run deploys it first), so every automation is shown as a first deploy and nothing is pruned`,
        ]
      : []),
    ...p.plans.flatMap(planLines),
    ...orphanLines(p.orphans, p.prune),
  ]
}

/** D8's order for the whole folder: each automation's steps, then the pruning after every create and update. Prints what changed. */
export async function execute(p: Prepared, deps: AutomationDeps, progress: Progress): Promise<void> {
  const { s, plans, orphans } = p
  const changed: string[] = []
  for (const plan of plans) {
    const done = await apply(s, plan, p.builds.get(plan)!, progress)
    if (done.length > 0) changed.push(`  ${plan.declared.name}: ${done.join(', ')}`)
  }
  // D8: after every create and update, so a run that stopped earlier has removed nothing.
  if (p.prune)
    for (const orphan of orphans) {
      const parts = await findParts(s, orphan.automation_name!)
      deps.out(`remove ${orphan.automation_name}`)
      for (const line of removeLines(parts)) deps.out(line)
      await removeParts(s, deps, progress, parts)
      changed.push(`  ${orphan.automation_name}: removed`)
    }
  if (changed.length > 0) {
    deps.out('changed:')
    for (const line of changed) deps.out(line)
  }
  const touched = plans.filter((plan) => !isIdle(plan))
  if (touched.length > 0) deps.out(`deployed ${touched.map((plan) => plan.declared.name).join(', ')}`)
}

export async function deploy(o: DeployOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  const p = await prepare({ ...o, deploysServer: false }, deps, progress)
  try {
    await deployPrepared(p, o, deps, progress)
  } finally {
    await p.release()
  }
}

async function deployPrepared(p: Prepared, o: DeployOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  for (const line of sectionLines(p)) deps.out(line)
  const pruning = o.prune && p.orphans.length > 0
  /** [[AGT1045]] D9: a run that minted a key says so on every exit that ends before the writes. */
  const keyLine = () => {
    if (p.keyed) deps.out(o.dryRun ? dryRunKeyLine : readKeyLine)
  }
  if (p.plans.length === 0 && !pruning) {
    keyLine()
    deps.out('no automations to deploy')
    return
  }
  if (o.dryRun) {
    if (p.keyed) deps.out(dryRunKeyLine)
    deps.out('dry run: nothing was changed')
    return
  }
  if (p.idle) {
    keyLine()
    deps.out('nothing to do: every automation is as its file declares it')
    return
  }
  if (!(await confirmProceed(deps, o.yes))) {
    deps.out(ABORT_LINE)
    return
  }
  await execute(p, deps, progress)
}

/** D8's order: the agent, its key, the Worker, the key secret, the subscription last, then its secret. Returns what changed. */
async function apply(s: Session, p: Plan, configPath: string, progress: Progress): Promise<string[]> {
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

  // [[DX1015]] D7: only a changed build is uploaded, and what is uploaded is the built bundle (`--no-bundle`) with the digest of exactly those bytes.
  if (p.upload) {
    step('deploy the Worker')
    wrangler(['deploy', '--no-bundle', '--var', `VIBASE_URL:${s.origin}`, '--var', `${DIGEST_VAR}:${p.digest}`])
    changed.push(p.workerExists ? 'Worker uploaded' : 'Worker created')
  }
  // [[CORE1039]]: a kept Worker whose workers.dev route is off (the deploy stopped at that step) is repaired here; the call retries Cloudflare's "does not exist yet".
  if (!p.upload && p.routeOff) {
    step('turn the workers.dev route on')
    await enableWorkerRoute(s.creds, p.worker, s.deps.fetch, s.deps.sleep)
    changed.push('workers.dev route enabled')
  }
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
    const made = s.vibase.createWebhook({
      agent_id: agentId,
      url: p.url,
      event_types: p.declared.on,
      ...(p.declared.where ? { where: p.declared.where } : {}),
      ...(p.declared.becomes ? { becomes: p.declared.becomes } : {}),
    })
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
