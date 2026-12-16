// `automations deploy` ([[DX992]] D6 to D9, [[DX1015]] D4 to D8, [[DX1051]], [[DX1052]]): the preflight over every automation, the plan, one question, then the one automations
// Worker and each automation in the order that sends nothing to a Worker that is not there. Everything is found by the automation's name, so running it again resumes.
import { dirname } from 'node:path'
import { AUTOMATION_NAME_PATTERN, openApiPath } from '@vibase/api'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import type { SchemaFileRun } from '../schema-file.js'
import { InstanceRefusal } from '../types.js'
import { findParts, removeLines, removeParts } from './remove.js'
import { uploadArgs } from './upload.js'
import { assertWithinCap, workflowName } from './build-shared.js'
import { placementOf, type WorkerPlacement } from './placement.js'
import { entryPath } from './reader.js'
import {
  isIdle,
  orphanLines,
  planAutomation,
  planLines,
  planShared,
  sharedLine,
  type Plan,
  type SharedPlan,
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
/** [[DX1052]]: Cloudflare's limit on a Workflow's name (the Worker is not served on workers.dev any more, so its name has no DNS label to fit). */
const MAX_WORKFLOW_NAME = 64

export interface DeployOptions {
  /** [[DX1015]] D8: remove the orphans (agents that carry an automation name no file has) after everything else. */
  prune: boolean
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

function select(read: AutomationDeclaration[], env: string, folderDir: string): AutomationDeclaration[] {
  for (const a of read) {
    if (!AUTOMATION_NAME_PATTERN.test(a.name))
      throw new InstanceRefusal(
        `${entryPath(folderDir, a.name)}: an automation's name must match ${AUTOMATION_NAME_PATTERN.source} (lower-case letters, digits and dashes, starting with a letter, at most 40)`,
      )
    const workflow = workflowName(a.name, env)
    if (workflow.length > MAX_WORKFLOW_NAME)
      throw new InstanceRefusal(
        `${a.name}: its Workflow would be named ${workflow}, longer than the ${MAX_WORKFLOW_NAME} characters Cloudflare allows: shorten the automation's name`,
      )
    if (a.on.length === 0) throw new InstanceRefusal(`${a.name}: it names no event type in \`on\``)
    if (!a.scopes.includes(DELIVERY_SCOPE))
      throw new InstanceRefusal(
        `${a.name}: its scopes lack ${DELIVERY_SCOPE}: Vibase delivers no event to an agent without it, so the automation would never run. Add '${DELIVERY_SCOPE}' to scopes in ${entryPath(folderDir, a.name)} (a deploy never adds a scope itself)`,
      )
  }
  return read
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

/** One Worker of the placement: its plan, the config its upload is made from and its key secrets are put with, and what it hosts. */
export interface HostedPlan extends SharedPlan {
  configPath: string
  placement: WorkerPlacement
}

export interface PrepareOptions {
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
  /** [[DX1052]] D1 (1052.5), [[DX1059]] D7: every Worker of the placement, planned once each; today one, and it exists with no automation file too (an empty build). */
  shared: HostedPlan[]
  /** The line each upload made (`<worker>: Worker uploaded`), once it was made: `execute` skips an upload that was made ahead of the instance Worker ([[DX1052]] D7). */
  uploaded: Map<string, string>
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
  // [[DX1051]] D4: the cap is a count of files, so it is checked before any file is read.
  assertWithinCap(deps.fileNames(s.folder.dir))
  const { declarations: read, files } = await deps.declarations(s.folder.dir, [])
  const chosen = select(read, s.settings.env, s.folder.dir)
  // [[DX1052]] D1: a run with nothing to reconcile has only the empty Worker to put, with the credentials that deploy the instance's own: only a run that touches agents checks the account.
  if (files.length > 0 || o.prune) await checkAccount(s)
  const placed = placementOf(deps)({ env: s.settings.env, names: files })
  if (chosen.length > 0) await checkCatalog(s, chosen, o.deploysServer, o.schema ?? null)
  // The build is made before the first write, so a folder that cannot be built changes nothing; the plan needs its digest.
  const builds = []
  for (const placement of placed)
    builds.push(
      await deps.buildShared({ folderDir: s.folder.dir, env: s.settings.env, vibaseUrl: s.origin, placement }),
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
  const shared: HostedPlan[] = []
  for (const [i, placement] of placed.entries()) {
    const built = builds[i]!
    shared.push({
      ...(await planShared(s, { worker: placement.worker, digest: built.digest, digests: built.digests })),
      configPath: built.configPath,
      placement,
    })
  }
  // [[DX1059]] D7: an automation's key is held, and put, on the Worker that hosts it.
  const plans = chosen.map((declared) =>
    planAutomation(s, { declared, held: hostOf(shared, declared.name).secrets, columnAbsent }),
  )
  const orphans = marked.filter((a) => !files.includes(a.automation_name!))
  const pruning = o.prune && orphans.length > 0
  return {
    s,
    plans,
    orphans,
    prune: o.prune,
    shared,
    uploaded: new Map(),
    columnAbsent,
    idle: !columnAbsent && !pruning && !shared.some((w) => w.upload) && plans.every(isIdle),
    keyed,
    release: () => s.release(),
  }
}

/** The Worker of the placement that hosts `name`. */
function hostOf(shared: readonly HostedPlan[], name: string): HostedPlan {
  const host = shared.find((w) => w.placement.names.includes(name))
  if (!host) throw new InstanceRefusal(`${name} is hosted by no automations Worker of the placement`)
  return host
}

/** The plan's lines: each Worker, each automation, then the orphans. */
export function sectionLines(p: Prepared): string[] {
  return [
    ...(p.columnAbsent
      ? [
          `the automations are planned after the migrations: the instance's server has no deploy agent yet (this run deploys it first), so every automation is shown as a first deploy and nothing is pruned`,
        ]
      : []),
    ...p.shared.map(sharedLine),
    ...p.plans.flatMap(planLines),
    ...orphanLines(p.orphans, p.prune),
  ]
}

/**
 * [[DX1052]] D1, D7, [[DX1059]] D7: uploads each automations Worker of the placement whose build changed, once; `upgrade` and `redeploy` call it ahead of the instance Worker (the instance is bound to them), `execute` calls it first
 * otherwise. What is uploaded is the built bundle (`--no-bundle`) with the digest of exactly those bytes ([[DX1015]] D7).
 */
export function uploadShared(p: Prepared, progress: Progress): void {
  for (const shared of p.shared) {
    if (!shared.upload || p.uploaded.has(shared.worker)) continue
    progress.begin(shared.worker, 'deploy the Worker')
    p.s.wrangler(
      uploadArgs({
        worker: shared.worker,
        origin: p.s.origin,
        digest: shared.digest,
        digests: shared.digests,
        configPath: shared.configPath,
      }),
      { cwd: dirname(shared.configPath) },
    )
    p.uploaded.set(shared.worker, `  ${shared.worker}: Worker ${shared.exists ? 'uploaded' : 'created'}`)
  }
}

/** D8's order for the whole folder: the Worker, each automation's steps, then the pruning after every create and update. Prints what changed. */
export async function execute(p: Prepared, deps: AutomationDeps, progress: Progress): Promise<void> {
  const { s, plans, orphans } = p
  const changed: string[] = []
  uploadShared(p, progress)
  changed.push(...p.uploaded.values())
  for (const plan of plans) {
    const host = hostOf(p.shared, plan.declared.name)
    const done = await apply(s, plan, host.worker, host.configPath, progress)
    if (done.length > 0) changed.push(`  ${plan.declared.name}: ${done.join(', ')}`)
  }
  // D8: after every create and update, so a run that stopped earlier has removed nothing.
  if (p.prune)
    for (const orphan of orphans) {
      // [[DX1059]] D7: an orphan has no file, so the placement is asked with its name added; the Worker it hosts is where its secret is.
      const orphanName = orphan.automation_name!
      const there = placementOf(deps)({
        env: s.settings.env,
        names: [...new Set([...p.shared.flatMap((w) => w.placement.names), orphanName])],
      })
      const worker = there.find((w) => w.names.includes(orphanName))?.worker ?? p.shared[0]!.worker
      const parts = await findParts(s, orphanName, worker)
      deps.out(`remove ${orphanName}`)
      for (const line of removeLines(parts, null)) deps.out(line)
      await removeParts(s, deps, progress, parts, { configPath: p.shared[0]!.configPath, upload: null })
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
  if (p.plans.length === 0 && !pruning && !p.shared.some((w) => w.upload)) {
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

/** D8's order: the agent, its key and the key's secret, then the subscription. Returns what changed. The Worker is there: `execute` uploaded it first. */
async function apply(s: Session, p: Plan, worker: string, configPath: string, progress: Progress): Promise<string[]> {
  const { name } = p.declared
  const changed: string[] = []
  const step = (what: string) => progress.begin(name, what)
  const wrangler = (args: string[], input?: string) =>
    s.wrangler([...args, '--name', worker, '-c', configPath], {
      cwd: dirname(configPath),
      ...(input === undefined ? {} : { input }),
    })
  /** The one way a secret leaves this process: on wrangler's stdin. */
  const put = (secret: string, value: string) => {
    step(`put ${secret}`)
    wrangler(['secret', 'put', secret], value)
    changed.push(`${secret} put`)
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

  if (p.key.action !== 'keep') {
    for (const id of p.key.revoke) {
      step('revoke the old key')
      s.vibase.revokeKey(id)
    }
    // Before Vibase makes a new value, the Worker's old one is removed: a run that stops before the put then leaves the secret missing, which the next run repairs, instead of an old value that looks present.
    if (p.holdsKey) {
      step(`delete the old ${p.secret}`)
      wrangler(['secret', 'delete', p.secret])
    }
    step('issue the key')
    const issued = s.vibase.createKey(agentId)
    s.mask(issued.key)
    changed.push(p.key.action === 'issue' ? 'key issued' : 'key replaced')
    put(p.secret, issued.key)
  }

  const sub = p.subscription
  for (const id of sub.delete) {
    step('delete the extra subscription')
    s.vibase.deleteWebhook(id)
    changed.push(`subscription ${id} deleted`)
  }
  if (sub.action === 'create') {
    step('create the subscription')
    const made = s.vibase.createWebhook({
      agent_id: agentId,
      url: p.url,
      event_types: p.declared.on,
      ...(p.declared.where ? { where: p.declared.where } : {}),
      ...(p.declared.becomes ? { becomes: p.declared.becomes } : {}),
    })
    // [[DX1051]] D5: nothing verifies a signature on the service binding, so the secret the server made is never read; it is still never printed.
    if (made.secret) s.mask(made.secret)
    changed.push('subscription created')
  } else if (sub.action === 'update') {
    step('update the subscription')
    s.vibase.updateWebhook(sub.id!, sub.patch)
    changed.push(`subscription updated (${sub.changes.join(', ')})`)
  }
  return changed
}
