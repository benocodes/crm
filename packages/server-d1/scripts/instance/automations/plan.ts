// What one automation's deploy will do ([[DX992]] D5, D6, D7, D9): the file's declaration against the state file and the live records, read-only,
// and the lines that say it.
import { readWorkerSettings } from '../cf-api.js'
import { InstanceRefusal } from '../types.js'
import type { AutomationDeclaration } from './ports.js'
import type { Session } from './session.js'
import { STATE_FILE, type StateEntry } from './state.js'
import type { Agent, Webhook } from './vibase-cli.js'

export const KEY_SECRET = 'VIBASE_API_KEY'
export const HOOK_SECRET = 'WEBHOOK_SECRET'

export interface Plan {
  /** The declaration, its scopes and event types without repeats. */
  declared: AutomationDeclaration
  worker: string
  url: string
  /** The state entry, `null` before the first deploy. */
  entry: StateEntry | null
  agent: {
    /** `null`: to be created. */
    id: string | null
    patch: { name?: string; scopes?: string[] }
    /** The differences, as the plan writes them. */
    changes: string[]
    disabled: boolean
  }
  /** Set when `--adopt` takes an agent over: how many live keys it already has. */
  adopted: { oldKeys: number } | null
  key: {
    action: 'issue' | 'keep' | 'replace'
    /** A live key to revoke first: the recorded one that never reached the Worker. */
    revoke: string | null
  }
  workerExists: boolean
  /** Which of the two secrets the Worker holds now. */
  holds: { key: boolean; hook: boolean }
  subscription: {
    /** `none`: it has none, and Vibase makes none for a disabled agent. */
    action: 'create' | 'keep' | 'update' | 'none'
    id: string | null
    status: Webhook['status'] | null
    patch: { url?: string; event_types?: string[] }
    changes: string[]
    /** The existing subscription gets a new secret, because the Worker's cannot be trusted to be it. */
    rotate: boolean
  }
}

const unique = (list: readonly string[]) => [...new Set(list)]
const difference = (from: readonly string[], to: readonly string[]) => [
  ...to.filter((x) => !from.includes(x)).map((x) => `+${x}`),
  ...from.filter((x) => !to.includes(x)).map((x) => `-${x}`),
]

/** D5: the agent this automation's deploy works on, `null` when it is to be created. Refuses what cannot be told apart. */
function findAgent(
  s: Session,
  name: string,
  entry: StateEntry | null,
  adopt: string | undefined,
): { agent: Agent | null; adopting: boolean } {
  if (entry) {
    if (adopt !== undefined && adopt !== entry.agent_id)
      throw new InstanceRefusal(
        `${STATE_FILE} already records agent ${entry.agent_id} for ${name}: --adopt is for an automation with no entry`,
      )
    const agent = s.vibase.agent(entry.agent_id)
    // D9
    if (!agent)
      throw new InstanceRefusal(
        `${name}: the agent ${entry.agent_id} recorded in ${STATE_FILE} no longer exists: run vibase-server automations remove ${name}, then deploy again`,
      )
    return { agent, adopting: false }
  }
  if (adopt !== undefined) {
    const agent = s.vibase.agent(adopt)
    if (!agent) throw new InstanceRefusal(`--adopt: there is no agent ${adopt}`)
    if (agent.name !== name) throw new InstanceRefusal(`--adopt: agent ${adopt} is named ${agent.name}, not ${name}`)
    return { agent, adopting: true }
  }
  const same = s.vibase.agentsNamed(name)
  if (same.length > 0)
    throw new InstanceRefusal(
      `${name} has no entry in ${STATE_FILE}, but Vibase already has an agent of that name (${same.map((a) => a.id).join(', ')}): if it is this automation's, run vibase-server automations deploy ${name} --adopt <agent-id>; otherwise rename the file or that agent`,
    )
  return { agent: null, adopting: false }
}

export async function planAutomation(
  s: Session,
  o: { declared: AutomationDeclaration; worker: string; url: string; entry: StateEntry | null; adopt?: string },
): Promise<Plan> {
  const { worker, url, entry } = o
  const declared = { name: o.declared.name, on: unique(o.declared.on), scopes: unique(o.declared.scopes).sort() }
  const { agent, adopting } = findAgent(s, declared.name, entry, o.adopt)
  const live = await readWorkerSettings(s.creds, worker, s.deps.fetch)
  const holds = {
    key: live?.secrets.includes(KEY_SECRET) ?? false,
    hook: live?.secrets.includes(HOOK_SECRET) ?? false,
  }

  const patch: Plan['agent']['patch'] = {}
  const changes: string[] = []
  if (agent) {
    const scopes = difference(agent.scopes, declared.scopes)
    if (scopes.length > 0) {
      patch.scopes = declared.scopes
      changes.push(...scopes)
    }
    if (agent.name !== declared.name) {
      patch.name = declared.name
      changes.push(`name ${agent.name} -> ${declared.name}`)
    }
  }
  const disabled = agent !== null && agent.disabled_at !== null

  let key: Plan['key'] = { action: 'issue', revoke: null }
  if (entry?.api_key_id !== undefined) {
    const recorded = s.vibase.key(entry.api_key_id)
    if (!recorded || recorded.revoked_at !== null) key = { action: 'replace', revoke: null }
    else if (!holds.key) key = { action: 'replace', revoke: recorded.id }
    else key = { action: 'keep', revoke: null }
  }
  const adopted = adopting ? { oldKeys: s.vibase.keysOf(agent!.id).filter((k) => k.revoked_at === null).length } : null

  let hook: Webhook | null = null
  if (adopting) {
    const atUrl = s.vibase.webhooksOf(agent!.id).filter((w) => w.url === url)
    hook = atUrl.find((w) => w.status === 'active') ?? atUrl[0] ?? null
  } else if (entry?.webhook_id !== undefined) hook = s.vibase.webhook(entry.webhook_id)

  let subscription: Plan['subscription'] = {
    action: disabled ? 'none' : 'create',
    id: null,
    status: null,
    patch: {},
    changes: [],
    rotate: false,
  }
  if (hook) {
    const hookPatch: Plan['subscription']['patch'] = {}
    const types = difference(hook.event_types, declared.on)
    if (types.length > 0) hookPatch.event_types = declared.on
    if (hook.url !== url) hookPatch.url = url
    const hookChanges = [...types, ...(hookPatch.url ? [`url ${hook.url} -> ${url}`] : [])]
    subscription = {
      action: hookChanges.length > 0 ? 'update' : 'keep',
      id: hook.id,
      status: hook.status,
      patch: hookPatch,
      changes: hookChanges,
      // An adopted subscription's secret was never seen by this folder.
      rotate: adopting || !holds.hook,
    }
  }
  return {
    declared,
    worker,
    url,
    entry,
    agent: { id: agent?.id ?? null, patch, changes, disabled },
    adopted,
    key,
    workerExists: live !== null,
    holds,
    subscription,
  }
}

/** D9: what a person or Vibase turned off, which a deploy leaves, with the command that turns it back on. */
function leftOff(p: Plan): string[] {
  const lines: string[] = []
  if (p.agent.disabled)
    lines.push(`the agent is disabled; turn it on with: vibase agents update ${p.agent.id} --no-disabled`)
  const resume = `vibase webhooks update ${p.subscription.id} --status active`
  if (p.subscription.status === 'paused') lines.push(`the subscription is paused; resume it with: ${resume}`)
  if (p.subscription.status === 'disabled')
    lines.push(`Vibase disabled the subscription after repeated failures; once the Worker is fixed, run: ${resume}`)
  return lines
}

export function planLines(p: Plan): string[] {
  const { agent, key, subscription: sub } = p
  const diff = agent.changes.length > 0 ? `: ${agent.changes.join(', ')}` : ''
  const agentLine =
    agent.id === null
      ? `create ${p.declared.name}`
      : p.adopted
        ? `adopt ${agent.id}${diff}`
        : `${diff ? 'update' : 'keep'} ${agent.id}${diff}`
  const old = p.adopted?.oldKeys ?? 0
  const keyLine = `${key.action}${old > 0 ? ` (${old} old key${old === 1 ? '' : 's'} of this agent are left as they are)` : ''}`
  const hookPut = sub.action === 'create' || sub.rotate
  const subLine = {
    create: `create for ${p.declared.on.join(', ')}`,
    keep: `keep ${sub.id}`,
    update: `update ${sub.id}: ${sub.changes.join(', ')}`,
    none: 'none while the agent is disabled',
  }[sub.action]
  return [
    p.declared.name,
    `  agent: ${agentLine}`,
    `  scopes: ${p.declared.scopes.join(', ') || 'none'} (write includes request_approval)`,
    `  key: ${keyLine}`,
    `  worker: deploy ${p.worker} at ${p.url}`,
    `  secrets: ${KEY_SECRET} ${key.action === 'keep' ? 'keep' : 'put'}, ${HOOK_SECRET} ${hookPut ? 'put' : 'keep'}`,
    `  subscription: ${subLine}`,
    ...leftOff(p).map((l) => `  left off: ${l}`),
  ]
}
