// What one automation's deploy will do ([[DX992]] D6, D7, D9, [[DX1015]] D4, D5, D6): the file's declaration against the live records, found by the automation's name,
// read-only, and the lines that say it.
import { readWorkerSettings } from '../cf-api.js'
import type { AutomationDeclaration } from './ports.js'
import type { Session } from './session.js'
import type { Agent, Webhook } from './vibase-cli.js'

export const KEY_SECRET = 'VIBASE_API_KEY'
export const HOOK_SECRET = 'WEBHOOK_SECRET'
/** [[DX1015]] D7: the plain var that holds the digest of the build a Worker was uploaded from. */
export const DIGEST_VAR = 'VIBASE_AUTOMATION_DIGEST'

/** D4 of [[DX992]]: the name of an automation's Worker and Workflow. */
export const workerName = (automation: string, env: string): string => `vb-auto-${automation}-${env}`

export interface Plan {
  /** The declaration, its scopes and event types without repeats. */
  declared: AutomationDeclaration
  worker: string
  url: string
  agent: {
    /** `null`: to be created. */
    id: string | null
    patch: { name?: string; scopes?: string[] }
    /** The differences, as the plan writes them. */
    changes: string[]
    disabled: boolean
  }
  key: {
    action: 'issue' | 'keep' | 'replace'
    /** [[DX1015]] D5: every live key of the agent that is not kept, revoked first. */
    revoke: string[]
  }
  workerExists: boolean
  /** [[DX1015]] D7: the build's digest, and whether the Worker is uploaded: it is missing, carries no digest, or carries another. */
  digest: string
  upload: boolean
  /** Which of the two secrets the Worker holds now. */
  holds: { key: boolean; hook: boolean }
  subscription: {
    /** `none`: it has none, and Vibase makes none for a disabled agent. */
    action: 'create' | 'keep' | 'update' | 'none'
    id: string | null
    status: Webhook['status'] | null
    patch: { url?: string; event_types?: string[] }
    changes: string[]
    /** [[DX1015]] D5: the other subscriptions of the agent, deleted. */
    delete: string[]
    /** The kept subscription gets a new secret, because the Worker's cannot be trusted to be it. */
    rotate: boolean
  }
}

const unique = (list: readonly string[]) => [...new Set(list)]
const difference = (from: readonly string[], to: readonly string[]) => [
  ...to.filter((x) => !from.includes(x)).map((x) => `+${x}`),
  ...from.filter((x) => !to.includes(x)).map((x) => `-${x}`),
]

export async function planAutomation(
  s: Session,
  o: {
    declared: AutomationDeclaration
    worker: string
    url: string
    digest: string
    /** [[DX1015]] D11: the live server has no `automation_name`: no agent is looked up, every automation is a first deploy. */
    columnAbsent?: boolean
  },
): Promise<Plan> {
  const { worker, url } = o
  const declared = { name: o.declared.name, on: unique(o.declared.on), scopes: unique(o.declared.scopes).sort() }
  // D4: by the name the agent carries; an agent of the same display name with no marker is not looked at.
  const agent = o.columnAbsent === true ? null : s.vibase.agentOf(declared.name)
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

  // D5: exactly one live key, and only when the Worker holds it, is kept.
  const liveKeys = agent ? s.vibase.liveKeysOf(agent.id, s.deps.now()) : []
  const key: Plan['key'] =
    liveKeys.length === 1 && holds.key
      ? { action: 'keep', revoke: [] }
      : { action: liveKeys.length === 0 ? 'issue' : 'replace', revoke: liveKeys.map((k) => k.id) }

  // D5: one subscription is kept, the one at the Worker's URL, else the oldest (the lowest UUIDv7 id); the others are deleted.
  const hooks = agent ? s.vibase.webhooksOf(agent.id).sort((a, b) => (a.id < b.id ? -1 : 1)) : []
  const hook = hooks.find((w) => w.url === url) ?? hooks[0] ?? null
  const extra = hooks.filter((w) => w !== hook).map((w) => w.id)

  let subscription: Plan['subscription'] = {
    action: disabled ? 'none' : 'create',
    id: null,
    status: null,
    patch: {},
    changes: [],
    delete: extra,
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
      delete: extra,
      // The Worker may hold a deleted subscription's secret, and cannot be asked.
      rotate: !holds.hook || extra.length > 0,
    }
  }
  return {
    declared,
    worker,
    url,
    agent: { id: agent?.id ?? null, patch, changes, disabled },
    key,
    workerExists: live !== null,
    digest: o.digest,
    upload: live === null || live.plain[DIGEST_VAR] !== o.digest,
    holds,
    subscription,
  }
}

/** D8: the lines of the plan's `orphans:` block, one per agent that carries an automation name no file has. */
export function orphanLines(orphans: readonly Agent[], prune: boolean): string[] {
  if (orphans.length === 0) return []
  return [
    'orphans:',
    ...orphans.map(
      (a) =>
        `  ${a.automation_name}: agent ${a.id}${a.disabled_at !== null ? ' (disabled)' : ''}, no automation file: ${prune ? 'remove (its subscriptions, keys, Workflow and Worker go; the agent is disabled, and keeps its history)' : 'left as it is (add --prune to remove it)'}`,
    ),
  ]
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

/** Nothing of the plan changes anything: the Worker runs this build, the agent, the key and the subscription are as declared, and both secrets are on the Worker. */
export const isIdle = (p: Plan): boolean =>
  !p.upload &&
  p.agent.id !== null &&
  p.agent.changes.length === 0 &&
  p.key.action === 'keep' &&
  (p.subscription.action === 'keep' || p.subscription.action === 'none') &&
  p.subscription.delete.length === 0 &&
  !p.subscription.rotate

/** D6: an automation with nothing to do and nothing a person turned off is one line, `<name>: no change`; anything else is its whole block. */
export const isNoChange = (p: Plan): boolean => isIdle(p) && leftOff(p).length === 0

export function planLines(p: Plan): string[] {
  if (isNoChange(p)) return [`${p.declared.name}: no change`]
  const { agent, key, subscription: sub } = p
  const diff = agent.changes.length > 0 ? `: ${agent.changes.join(', ')}` : ''
  const agentLine = agent.id === null ? `create ${p.declared.name}` : `${diff ? 'update' : 'keep'} ${agent.id}${diff}`
  const revoked = key.revoke.length > 0 ? ` (revoke ${key.revoke.join(', ')})` : ''
  const keyLine = `${key.action}${revoked}`
  const hookPut = sub.action === 'create' || sub.rotate
  const deleted = sub.delete.length > 0 ? ` (delete ${sub.delete.join(', ')})` : ''
  const subLine = `${
    {
      create: `create for ${p.declared.on.join(', ')}`,
      keep: `keep ${sub.id}`,
      update: `update ${sub.id}: ${sub.changes.join(', ')}`,
      none: 'none while the agent is disabled',
    }[sub.action]
  }${deleted}`
  return [
    p.declared.name,
    `  agent: ${agentLine}`,
    `  scopes: ${p.declared.scopes.join(', ') || 'none'} (write includes request_approval)`,
    `  key: ${keyLine}`,
    p.upload ? `  worker: deploy ${p.worker} at ${p.url}` : `  worker: keep ${p.worker} (it runs this build)`,
    `  secrets: ${KEY_SECRET} ${key.action === 'keep' ? 'keep' : 'put'}, ${HOOK_SECRET} ${hookPut ? 'put' : 'keep'}`,
    `  subscription: ${subLine}`,
    ...leftOff(p).map((l) => `  left off: ${l}`),
  ]
}
