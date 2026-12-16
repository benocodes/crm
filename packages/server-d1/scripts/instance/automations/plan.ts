// What a deploy will do ([[DX992]] D6, D7, D9, [[DX1015]] D4, D5, D6, [[DX1052]] D1, D4, D8): the one shared Worker, and each automation's declaration against the live records found by its name,
// read-only, and the lines that say them.
import { readWorkerSettings } from '../cf-api.js'
import type { AutomationDeclaration, Conditions } from './ports.js'
import type { Session } from './session.js'
import type { Agent, LiveConditions, Webhook } from './vibase-cli.js'

/** [[DX1051]] D4: an automation's key is its own secret on the shared Worker: `deal-stage` is `VIBASE_API_KEY_DEAL_STAGE`. A test holds this equal to `@vibase/automation`'s `keySecretName`, which the Worker reads. */
export const keySecretOf = (name: string): string => `VIBASE_API_KEY_${name.toUpperCase().replaceAll('-', '_')}`
/** [[API1050]] D1: the address of an automation's subscription: delivered through the instance's `AUTOMATIONS` binding, to the router's `/<name>`. */
export const subscriptionUrl = (name: string): string => `automation:${name}`
/** [[DX1015]] D7: the plain var that holds the digest of the build a Worker was uploaded from. */
export const DIGEST_VAR = 'VIBASE_AUTOMATION_DIGEST'
/** [[DX1059]] D8: the plain var that holds each hosted automation's own digest, as sorted `<name>=<digest>` pairs joined by commas. */
export const DIGESTS_VAR = 'VIBASE_AUTOMATION_DIGESTS'

export const digestsValue = (digests: Readonly<Record<string, string>>): string =>
  Object.keys(digests)
    .sort()
    .map((name) => `${name}=${digests[name]}`)
    .join(',')

const parseDigests = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split(',')
      .filter((pair) => pair.includes('='))
      .map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  )

/** [[DX1052]] D1: the one Worker of the folder, planned once: uploaded when it is missing, carries no digest, or carries another. */
export interface SharedPlan {
  worker: string
  /** The Worker exists. */
  exists: boolean
  /** The build's digest, and whether the Worker is uploaded. */
  digest: string
  /** [[DX1059]] D8: each hosted automation's own digest. */
  digests: Record<string, string>
  upload: boolean
  /** The names of the secrets the Worker holds now. */
  secrets: string[]
  /** [[DX1059]] D9: what an upload changes among the automations; `null` when nothing is uploaded or the Worker is new. */
  change: SharedChange | null
}

/** D9: the automations an upload adds, changes and drops against the live `VIBASE_AUTOMATION_DIGESTS`, or `recorded: false` when the live Worker has none. */
export interface SharedChange {
  recorded: boolean
  added: string[]
  changed: string[]
  dropped: string[]
}

export interface Plan {
  /** The declaration, its scopes and event types without repeats; `where` and `becomes` as the file gave them, absent when it gave none. */
  declared: AutomationDeclaration
  /** The secret this automation's key is put in. */
  secret: string
  /** The subscription's address, `automation:<name>`. */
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
  /** The Worker holds this automation's key secret now. */
  holdsKey: boolean
  subscription: {
    /** `none`: it has none, and Vibase makes none for a disabled agent. */
    action: 'create' | 'keep' | 'update' | 'none'
    id: string | null
    status: Webhook['status'] | null
    patch: { url?: string; event_types?: string[]; where?: Conditions | null; becomes?: Conditions | null }
    changes: string[]
    /** [[DX1015]] D5: the other subscriptions of the agent, deleted. */
    delete: string[]
  }
}

const unique = (list: readonly string[]) => [...new Set(list)]
const difference = (from: readonly string[], to: readonly string[]) => [
  ...to.filter((x) => !from.includes(x)).map((x) => `+${x}`),
  ...from.filter((x) => !to.includes(x)).map((x) => `-${x}`),
]

/** [[DX1035]] D9b: conditions as a comparison sees them: a bare string is its one-element list, the conditions of a field and the fields themselves are in one order, and none (`null`, an absent key, `{}`) is an empty map. */
export function canonicalConditions(c: LiveConditions | Conditions | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const field of Object.keys(c ?? {}).sort()) {
    const value = c![field]!
    const list = (typeof value === 'string' ? [value] : [...value]).sort()
    if (list.length > 0) out[field] = list
  }
  return out
}

const show = (c: Record<string, string[]>, field: string) => c[field]!.join(', ')

/** One change line per field that differs, in the style of the scope lines: `where +f: <conditions>`, `where -f`, `where ~f: <live> -> <declared>`. */
function conditionChanges(
  key: 'where' | 'becomes',
  live: Record<string, string[]>,
  declared: Record<string, string[]>,
) {
  const lines: string[] = []
  for (const f of [...new Set([...Object.keys(declared), ...Object.keys(live)])].sort()) {
    if (!(f in live)) lines.push(`${key} +${f}: ${show(declared, f)}`)
    else if (!(f in declared)) lines.push(`${key} -${f}`)
    else if (show(live, f) !== show(declared, f)) lines.push(`${key} ~${f}: ${show(live, f)} -> ${show(declared, f)}`)
  }
  return lines
}

/** How a subscription's conditions read in a `create` line. */
export function describeConditions(declared: Pick<AutomationDeclaration, 'where' | 'becomes'>): string {
  const parts = (['where', 'becomes'] as const).flatMap((key) => {
    const c = canonicalConditions(declared[key])
    return Object.keys(c).map((f) => `${key} ${f}: ${show(c, f)}`)
  })
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

/** [[DX1052]] D1: reads the shared Worker (one read) and compares its digest with the build's. */
export async function planShared(
  s: Session,
  o: { worker: string; digest: string; digests: Readonly<Record<string, string>> },
): Promise<SharedPlan> {
  const live = await readWorkerSettings(s.creds, o.worker, s.deps.fetch)
  const upload = live === null || live.plain[DIGEST_VAR] !== o.digest
  let change: SharedChange | null = null
  if (live !== null && upload) {
    const recorded = live.plain[DIGESTS_VAR]
    // A Worker with no automation has no var to record (the empty build puts none): its live side is empty, not unrecorded.
    const before = recorded !== undefined ? parseDigests(recorded) : Object.keys(o.digests).length === 0 ? {} : null
    const names = Object.keys(o.digests)
    change =
      before === null
        ? { recorded: false, added: [], changed: [], dropped: [] }
        : {
            recorded: true,
            added: names.filter((n) => !(n in before)).sort(),
            changed: names.filter((n) => n in before && before[n] !== o.digests[n]).sort(),
            dropped: Object.keys(before)
              .filter((n) => !names.includes(n))
              .sort(),
          }
  }
  return {
    worker: o.worker,
    exists: live !== null,
    digest: o.digest,
    digests: { ...o.digests },
    upload,
    secrets: live?.secrets ?? [],
    change,
  }
}

export function planAutomation(
  s: Session,
  o: {
    declared: AutomationDeclaration
    /** The secrets the shared Worker holds now. */
    held: readonly string[]
    /** [[DX1015]] D11: the live server has no `automation_name`: no agent is looked up, every automation is a first deploy. */
    columnAbsent?: boolean
  },
): Plan {
  const declared: AutomationDeclaration = {
    name: o.declared.name,
    on: unique(o.declared.on),
    scopes: unique(o.declared.scopes).sort(),
    ...(o.declared.where ? { where: o.declared.where } : {}),
    ...(o.declared.becomes ? { becomes: o.declared.becomes } : {}),
  }
  const secret = keySecretOf(declared.name)
  const url = subscriptionUrl(declared.name)
  // D4: by the name the agent carries; an agent of the same display name with no marker is not looked at.
  const agent = o.columnAbsent === true ? null : s.vibase.agentOf(declared.name)
  const holdsKey = o.held.includes(secret)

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

  // D5: exactly one live key, and only when the Worker holds this automation's secret, is kept.
  const liveKeys = agent ? s.vibase.liveKeysOf(agent.id, s.deps.now()) : []
  const key: Plan['key'] =
    liveKeys.length === 1 && holdsKey
      ? { action: 'keep', revoke: [] }
      : { action: liveKeys.length === 0 ? 'issue' : 'replace', revoke: liveKeys.map((k) => k.id) }

  // D5: one subscription is kept, the one at the automation's address, else the oldest (the lowest UUIDv7 id); the others are deleted.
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
  }
  if (hook) {
    const hookPatch: Plan['subscription']['patch'] = {}
    const types = difference(hook.event_types, declared.on)
    if (types.length > 0) hookPatch.event_types = declared.on
    if (hook.url !== url) hookPatch.url = url
    // D9b: a key is patched only when it differs; a file that dropped one patches null.
    const conditionLines: string[] = []
    for (const key of ['where', 'becomes'] as const) {
      const live = canonicalConditions(hook[key])
      const want = canonicalConditions(declared[key])
      const lines = conditionChanges(key, live, want)
      if (lines.length === 0) continue
      hookPatch[key] = Object.keys(want).length > 0 ? (declared[key] as Conditions) : null
      conditionLines.push(...lines)
    }
    const hookChanges = [...types, ...(hookPatch.url ? [`url ${hook.url} -> ${url}`] : []), ...conditionLines]
    subscription = {
      action: hookChanges.length > 0 ? 'update' : 'keep',
      id: hook.id,
      status: hook.status,
      patch: hookPatch,
      changes: hookChanges,
      delete: extra,
    }
  }
  return {
    declared,
    secret,
    url,
    agent: { id: agent?.id ?? null, patch, changes, disabled },
    key,
    holdsKey,
    subscription,
  }
}

/** [[DX1059]] D9: what an upload to an existing Worker says it changes: the automations added, changed and dropped, or that only the Worker's own build did, or that the live Worker recorded no digests. */
function changeText(c: SharedChange): string {
  if (!c.recorded) return ' (automations not recorded on the live Worker: none is named)'
  const parts = [
    ...(c.added.length > 0 ? [`added ${c.added.join(', ')}`] : []),
    ...(c.changed.length > 0 ? [`changed ${c.changed.join(', ')}`] : []),
    ...(c.dropped.length > 0 ? [`dropped ${c.dropped.join(', ')}`] : []),
  ]
  return parts.length > 0 ? ` (${parts.join('; ')})` : " (the Worker's own build changed, no automation did)"
}

/** The Worker line of a plan (D8, [[DX1059]] D9): `no change`, `upload (new)`, or `upload` with what changed. */
export const sharedLine = (p: SharedPlan): string =>
  `automations Worker ${p.worker}: ${p.upload ? (p.exists ? `upload${p.change ? changeText(p.change) : ''}` : 'upload (new)') : 'no change'}`

/** D8: the lines of the plan's `orphans:` block, one per agent that carries an automation name no file has. */
export function orphanLines(orphans: readonly Agent[], prune: boolean): string[] {
  if (orphans.length === 0) return []
  return [
    'orphans:',
    ...orphans.map(
      (a) =>
        `  ${a.automation_name}: agent ${a.id}${a.disabled_at !== null ? ' (disabled)' : ''}, no automation file: ${prune ? 'remove (its subscriptions, keys, secret and Workflow go; the agent is disabled, and keeps its history)' : 'it no longer runs (its code leaves the Worker with its file); its agent, subscriptions, keys, secret and Workflow stay: add --prune to remove them'}`,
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

/** Nothing of the plan changes anything: the agent, the key and the subscription are as declared, and the key's secret is on the Worker. */
export const isIdle = (p: Plan): boolean =>
  p.agent.id !== null &&
  p.agent.changes.length === 0 &&
  p.key.action === 'keep' &&
  (p.subscription.action === 'keep' || p.subscription.action === 'none') &&
  p.subscription.delete.length === 0

/** D6 ([[DX1015]]): an automation with nothing to do and nothing a person turned off is one line, `<name>: no change`; anything else is its whole block. */
export const isNoChange = (p: Plan): boolean => isIdle(p) && leftOff(p).length === 0

export function planLines(p: Plan): string[] {
  if (isNoChange(p)) return [`${p.declared.name}: no change`]
  const { agent, key, subscription: sub } = p
  const diff = agent.changes.length > 0 ? `: ${agent.changes.join(', ')}` : ''
  const agentLine = agent.id === null ? `create ${p.declared.name}` : `${diff ? 'update' : 'keep'} ${agent.id}${diff}`
  const revoked = key.revoke.length > 0 ? ` (revoke ${key.revoke.join(', ')})` : ''
  const keyLine = `${key.action}${revoked}`
  const deleted = sub.delete.length > 0 ? ` (delete ${sub.delete.join(', ')})` : ''
  const subLine = `${
    {
      create: `create for ${p.declared.on.join(', ')}${describeConditions(p.declared)}`,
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
    `  secret: ${p.secret} ${key.action === 'keep' ? 'keep' : 'put'}`,
    `  subscription: ${subLine}`,
    ...leftOff(p).map((l) => `  left off: ${l}`),
  ]
}
