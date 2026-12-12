// `automations remove <name>` ([[DX992]] D10): the events stop first, the credential dies before the code that holds it, and the state entry goes
// last. Each step takes "already gone" as done, so running it again finishes a remove that stopped. The agent is disabled, never deleted.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readWorkerSettings } from '../cf-api.js'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import { InstanceRefusal } from '../types.js'
import { workflowExists } from './cloudflare.js'
import type { AutomationDeps } from './ports.js'
import type { Progress } from './progress.js'
import { checkAccount, checkLogin, openSession } from './session.js'
import { readState, STATE_FILE, writeState } from './state.js'
import { VibaseFailure } from './vibase-cli.js'

export interface RemoveOptions {
  name: string
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

export async function remove(o: RemoveOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  const s = openSession(o.secretsFile, deps)
  progress.redact = s.redact
  const state = readState(s.folder.dir)
  const entry = Object.hasOwn(state, o.name) ? state[o.name] : undefined
  if (!entry) throw new InstanceRefusal(`${o.name} is not deployed: ${STATE_FILE} has no entry for it`)
  checkLogin(s)
  await checkAccount(s)

  deps.out(`remove ${o.name}`)
  if (entry.webhook_id) deps.out(`  subscription ${entry.webhook_id}: delete`)
  if (entry.api_key_id) deps.out(`  key ${entry.api_key_id}: revoke`)
  deps.out(`  agent ${entry.agent_id}: disable (it keeps its history)`)
  deps.out(`  Workflow ${entry.worker}: delete, with its running instances`)
  deps.out(`  Worker ${entry.worker}: delete`)
  deps.out(`  ${STATE_FILE}: drop the entry`)
  if (o.dryRun) {
    deps.out('dry run: nothing was changed')
    return
  }
  if (!(await confirmProceed(deps, o.yes))) {
    deps.out(ABORT_LINE)
    return
  }

  const step = (what: string) => progress.begin(o.name, what)
  const gone = (what: string) => deps.out(`${what}: already gone`)
  if (entry.webhook_id) {
    step('delete the subscription')
    if (!s.vibase.deleteWebhook(entry.webhook_id)) gone('subscription')
  }
  if (entry.api_key_id) {
    step('revoke the key')
    if (s.vibase.revokeKey(entry.api_key_id) === null) gone('key')
  }
  step('disable the agent')
  try {
    s.vibase.updateAgent(entry.agent_id, { disabled: true })
  } catch (e) {
    if (!(e instanceof VibaseFailure && e.code === 'not_found')) throw e
    gone('agent')
  }
  // Asked of Cloudflare first: wrangler's own words for "not there" are not a contract.
  /** D10 amended ([[DX995]] 995.24): a delete that failed but left nothing behind is done, with wrangler's error as a note; one that left it is a failure. */
  const deleteIt = async (args: string[], exists: () => Promise<boolean>) => {
    try {
      s.wrangler(args, { cwd: deps.tmpRoot })
    } catch (e) {
      if (await exists()) throw e
      deps.out(`note: ${e instanceof Error ? e.message : 'the delete failed'}; Cloudflare reports it gone`)
    }
  }
  const workflowThere = () => workflowExists(s.creds, entry.worker, deps.fetch)
  const workerThere = async () => (await readWorkerSettings(s.creds, entry.worker, deps.fetch)) !== null
  step('delete the Workflow')
  if (await workflowThere()) await deleteIt(['workflows', 'delete', entry.worker], workflowThere)
  else gone('Workflow')
  step('delete the Worker')
  if (await workerThere()) await deleteIt(['delete', entry.worker], workerThere)
  else gone('Worker')
  step(`write ${STATE_FILE}`)
  delete state[o.name]
  writeState(s.folder.dir, state)

  deps.out(`removed ${o.name}; commit ${STATE_FILE}`)
  if (existsSync(join(s.folder.dir, 'automations', `${o.name}.ts`)))
    deps.out(
      `note: automations/${o.name}.ts is still there: delete it, unless you mean to deploy it again (with --adopt ${entry.agent_id})`,
    )
}
