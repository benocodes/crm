// `automations remove <name>` ([[DX992]] D10, [[DX1015]] D9) and the removal `--prune` runs for an orphan: the parts are found by the automation's name and
// the events stop first, and the agent is disabled and unmarked last, so a run that stopped is resumed by running it again. Each step takes "already gone" as
// done. The agent is disabled, never deleted. [[DX1054]] D10: the automation also leaves the one shared Worker: the Worker uploaded without it, its key secret and its Workflow deleted, all before the agent step.
import { AUTOMATION_NAME_PATTERN } from '@vibase/api'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readWorkerSettings, workflowExists } from '../cf-api.js'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import { InstanceRefusal } from '../types.js'
import type { AutomationDeps } from './ports.js'
import type { Progress } from './progress.js'
import { workflowName } from './build-shared.js'
import { placementOf } from './placement.js'
import { entryPath } from './reader.js'
import { keySecretOf, planShared, type SharedPlan } from './plan.js'
import { uploadArgs } from './upload.js'
import { acquireKey, checkAccount, dryRunKeyLine, openSession, type Session } from './session.js'
import { VibaseFailure, type Agent, type ApiKey, type Webhook } from './vibase-cli.js'

export interface RemoveOptions {
  name: string
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

/** What exists of one automation, found by its name. */
export interface Parts {
  name: string
  agent: Agent | null
  hooks: Webhook[]
  keys: ApiKey[]
  /** [[DX1054]] D10: what it holds on the shared Worker, by its name. */
  worker: string
  secret: string
  workflow: string
}

export async function findParts(s: Session, name: string, worker: string): Promise<Parts> {
  const agent = s.vibase.agentOf(name)
  return {
    name,
    agent,
    hooks: agent ? s.vibase.webhooksOf(agent.id) : [],
    keys: agent ? s.vibase.liveKeysOf(agent.id, s.deps.now()) : [],
    worker,
    secret: keySecretOf(name),
    workflow: workflowName(name, s.settings.env),
  }
}

const exists = (p: Parts) => p.agent !== null || p.hooks.length > 0 || p.keys.length > 0

/** What the Worker steps of a removal need: the upload's config, and the plan of the upload (`null`: the run's own upload already left the automation out, as `--prune`'s does). */
export interface WorkerSteps {
  configPath: string
  upload: SharedPlan | null
}

/** What `removeParts` will do, one line a part, in its order (the plan of `remove`). */
export function removeLines(p: Parts, upload: SharedPlan | null): string[] {
  return [
    ...p.hooks.map((h) => `  subscription ${h.id}: delete`),
    ...p.keys.map((k) => `  key ${k.id}: revoke`),
    ...(upload === null
      ? []
      : [`  automations Worker ${p.worker}: ${upload.upload ? 'upload without it' : 'no change'}`]),
    `  secret ${p.secret}: delete`,
    `  Workflow ${p.workflow}: delete`,
    ...(p.agent ? [`  agent ${p.agent.id}: disable and clear its automation name (it keeps its history)`] : []),
  ]
}

/** D10's order: subscriptions, keys, the Worker without it, its secret, its Workflow, then the one `agents.update`. */
export async function removeParts(
  s: Session,
  deps: AutomationDeps,
  progress: Progress,
  p: Parts,
  worker: WorkerSteps,
): Promise<void> {
  const step = (what: string) => progress.begin(p.name, what)
  const gone = (what: string) => deps.out(`${what}: already gone`)
  for (const h of p.hooks) {
    step('delete the subscription')
    if (!s.vibase.deleteWebhook(h.id)) gone('subscription')
  }
  for (const k of p.keys) {
    step('revoke the key')
    if (s.vibase.revokeKey(k.id) === null) gone('key')
  }
  if (worker.upload?.upload === true) {
    progress.begin(p.worker, 'deploy the Worker')
    s.wrangler(
      uploadArgs({
        worker: p.worker,
        origin: s.origin,
        digest: worker.upload.digest,
        digests: worker.upload.digests,
        configPath: worker.configPath,
      }),
      {
        cwd: dirname(worker.configPath),
      },
    )
  }
  // Read before the write: a secret that is not on the Worker (or a Worker that is not on the account) is already gone.
  step('delete its secret')
  const live = await readWorkerSettings(s.creds, p.worker, s.deps.fetch)
  if (live?.secrets.includes(p.secret) === true)
    s.wrangler(['secret', 'delete', p.secret, '--name', p.worker, '-c', worker.configPath], {
      cwd: dirname(worker.configPath),
    })
  else gone(`secret ${p.secret}`)
  // Read before the write (1054.13): no guess at wrangler's wording for a Workflow that is not there.
  step('delete its Workflow')
  if (await workflowExists(s.creds, p.workflow, s.deps.fetch))
    s.wrangler(['workflows', 'delete', p.workflow], { cwd: dirname(worker.configPath) })
  else gone(`Workflow ${p.workflow}`)
  if (p.agent) {
    step('disable the agent')
    try {
      s.vibase.updateAgent(p.agent.id, { disabled: true, automation_name: null })
    } catch (e) {
      if (!(e instanceof VibaseFailure && e.code === 'not_found')) throw e
      gone('agent')
    }
  }
}

export async function remove(o: RemoveOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  if (!AUTOMATION_NAME_PATTERN.test(o.name))
    throw new InstanceRefusal(
      `${o.name} is not an automation name: it must match ${AUTOMATION_NAME_PATTERN.source} (lower-case letters, digits and dashes, starting with a letter, at most 40)`,
    )
  const s = openSession(o.secretsFile, deps)
  progress.redact = s.redact
  await checkAccount(s)
  // [[AGT1045]] D9: no server is deployed here, so an instance without the deploy agent is refused before any write.
  try {
    await acquireKey(s, { deploysServer: false })
    await removeWith(s, o, deps, progress)
  } finally {
    await s.release()
  }
}

async function removeWith(s: Session, o: RemoveOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  // [[DX1059]] D7: the automation leaves the Worker that hosts it; the placement is asked with its name added, in case its file is already gone.
  const names = [...new Set([...deps.fileNames(s.folder.dir), o.name])]
  const host = placementOf(deps)({ env: s.settings.env, names }).find((w) => w.names.includes(o.name))
  if (!host) throw new InstanceRefusal(`${o.name} is hosted by no automations Worker of the placement`)
  const parts = await findParts(s, o.name, host.worker)
  if (!exists(parts)) throw new InstanceRefusal(`${o.name} is not deployed: no agent carries that automation name`)

  // [[DX1054]] D10: built before the first write, so a folder that cannot be built changes nothing.
  const built = await deps.buildShared({
    folderDir: s.folder.dir,
    env: s.settings.env,
    vibaseUrl: s.origin,
    exclude: [o.name],
    placement: host,
  })
  const upload = await planShared(s, { worker: parts.worker, digest: built.digest, digests: built.digests })

  deps.out(`remove ${o.name}`)
  for (const line of removeLines(parts, upload)) deps.out(line)
  if (o.dryRun) {
    deps.out(dryRunKeyLine)
    deps.out('dry run: nothing was changed')
    return
  }
  if (!(await confirmProceed(deps, o.yes))) {
    deps.out(ABORT_LINE)
    return
  }
  await removeParts(s, deps, progress, parts, { configPath: built.configPath, upload })
  deps.out(`removed ${o.name}`)
  const still = entryPath(s.folder.dir, o.name)
  if (existsSync(join(s.folder.dir, still)))
    deps.out(
      `note: ${still} is still there: the next vibase-server automations deploy (or redeploy, or upgrade) deploys it again, with a new agent; delete it to keep it removed`,
    )
}
