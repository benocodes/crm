// The static checks over what the reader found (CHN1066 D7, D8): pure, so each refusal is proven on its own. Every message names the file and the fix; every problem of
// the folder is returned, not the first only.
import { CONNECTOR_CHANNELS, RESERVED_PROVIDER_NAMES } from '@vibase/api'
import { CAPABILITIES, claimsIntersect } from '@vibase/connector'

/** What the reader's child found in one connector file, as plain data (the declaration may be anything a hand-written default export holds). */
export interface RawConnector {
  /** `connectors/<name>.ts` or `connectors/<name>/index.ts`, relative to the folder. */
  file: string
  /** The name the file gives (the id the connector must declare). */
  stem: string
  hasDefault?: boolean
  kind?: unknown
  version?: unknown
  id?: unknown
  provider?: { kind?: unknown; version?: unknown; id?: unknown; fingerprint?: unknown } | null
  channels?: unknown
  capabilities?: unknown
  receives?: unknown
  /** Which handlers the declaration holds as functions. */
  handlers?: Record<string, boolean>
  /** The class name of each entry of `workflows` (null for a value that is not a class). */
  workflows?: (string | null)[] | null
  /** The key of each entry of `workflows`, in the same order (1072.3). */
  workflowKeys?: string[] | null
  /** The declared tick: its `every_minutes` as found, whether `run` is a function; `invalid` for a tick that is not an object (1072.4); undefined when the connector has none. */
  tick?: { every_minutes?: unknown; run?: boolean; invalid?: boolean } | null
  [key: string]: unknown
}

/** D7: the id rule of a connector and of a provider. */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
/** 1072.4: a tick runs every n whole minutes, n from 1 to a day. */
export const TICK_MINUTES_MAX = 1440
/** 1072.23: what a class name must be for `export const <name>` in the generated entry. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const RESERVED_WORDS = new Set(
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await async arguments eval undefined'.split(
    ' ',
  ),
)
/** The entry's own bindings: `connector0`, `connector1`, ... and what it imports from core. */
const ENTRY_NAMES = /^connector\d+$/
const ENTRY_NAMES_EXACT = ['createInstanceWorker', 'connectorWorkflow', 'GmailSyncWorkflow', 'JobWorkflow']
/** D7: the Workflow classes core itself exports. */
export const CORE_WORKFLOW_CLASSES = ['GmailSyncWorkflow', 'JobWorkflow'] as const

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
const reserved = (name: string) => (RESERVED_PROVIDER_NAMES as readonly string[]).includes(name)

type Where = Record<string, string[]>
const isWhere = (v: unknown): v is Where =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(isStrings)
/** The claim of a connector whose `receives` is well formed; `undefined` is no claim. */
const claimOf = (r: RawConnector): { where?: Where } | undefined =>
  r.receives === undefined || r.receives === null ? undefined : (r.receives as { where?: Where })

function checkOne(r: RawConnector, serverVersion: string): string[] {
  const out: string[] = []
  const say = (m: string) => out.push(`${r.file}: ${m}`)
  if (!r.hasDefault) {
    say('it has no default export: export defineConnector({ ... }) as the default')
    return out
  }
  if (r.kind !== 'vibase.connector') {
    say("its default export is not a defineConnector declaration (no kind 'vibase.connector')")
    return out
  }
  if (r.version !== 1) {
    say(
      `its declaration is version ${JSON.stringify(r.version)}, which this vibase-server does not read: install @vibase/connector@${serverVersion}`,
    )
    return out
  }
  if (typeof r.id !== 'string' || !ID_PATTERN.test(r.id))
    say(
      `its id ${JSON.stringify(r.id)} does not match ${ID_PATTERN.source}: use lower case letters, digits and -, starting with a letter, at most 32 characters`,
    )
  else {
    if (r.id !== r.stem)
      say(`its id "${r.id}" is not the file name "${r.stem}": rename the file or the id so they are the same`)
    if (reserved(r.id))
      say(`its id "${r.id}" is a built-in name (${RESERVED_PROVIDER_NAMES.join(', ')}): choose another`)
  }
  const p = r.provider
  if (!p || typeof p !== 'object' || p.kind !== 'vibase.provider' || p.version !== 1)
    say(
      "its provider is not a defineProvider declaration (kind 'vibase.provider', version 1): create it with defineProvider",
    )
  else if (typeof p.id !== 'string' || !ID_PATTERN.test(p.id))
    say(`its provider id ${JSON.stringify(p.id)} does not match ${ID_PATTERN.source}`)
  else if (reserved(p.id))
    say(`its provider id "${p.id}" is a built-in name (${RESERVED_PROVIDER_NAMES.join(', ')}): choose another`)
  if (!isStrings(r.channels) || r.channels.length === 0) say('it must declare at least one channel')
  else
    for (const c of r.channels)
      if (!(CONNECTOR_CHANNELS as readonly string[]).includes(c))
        say(`its channel "${c}" is not one connectors carry (${CONNECTOR_CHANNELS.join(', ')})`)
  const handlers = r.handlers ?? {}
  if (!handlers.connect) say('it needs a connect handler: connections.create calls it')
  if (!isStrings(r.capabilities) || r.capabilities.length === 0) say('it must declare at least one capability')
  else {
    for (const c of r.capabilities)
      if (!(CAPABILITIES as readonly string[]).includes(c))
        say(`its capability "${c}" is not one of ${CAPABILITIES.join(', ')}`)
    for (const c of ['send', 'bulk_send'])
      if (r.capabilities.includes(c) && !handlers.send) say(`its capability ${c} needs a send handler`)
    if (r.capabilities.includes('capture') && !handlers.inject && !handlers.handle)
      say('its capability capture needs an inject or a handle handler (nothing could capture)')
  }
  if (r.receives !== undefined && r.receives !== null) {
    const c = r.receives as { where?: unknown }
    if (typeof c !== 'object' || (c.where !== undefined && !isWhere(c.where)))
      say(
        'its receives must be { where?: an object of string lists (a dotted path to the values it accepts) }: write it with defineConnector',
      )
  }
  if (r.workflows !== undefined && r.workflows !== null) {
    const keyOf = new Map<string, string>()
    r.workflows.forEach((name, i) => {
      if (name === null) return say('its workflows must be classes, each under a name')
      const key = r.workflowKeys?.[i] ?? String(i)
      if ((CORE_WORKFLOW_CLASSES as readonly string[]).includes(name))
        say(`its Workflow class ${name} is core's: rename it`)
      // 1072.23: the generated entry exports each class as `export const <name>`.
      else if (!IDENTIFIER.test(name) || RESERVED_WORDS.has(name))
        say(
          `its Workflow class name "${name}" is not a plain identifier the Worker can export (an anonymous class takes its key's name): give the class a name, such as class ${'SyncFlow'} { ... }`,
        )
      else if (ENTRY_NAMES.test(name) || ENTRY_NAMES_EXACT.includes(name))
        say(`its Workflow class name "${name}" is one of the generated entry's own names: rename the class`)
      const first = keyOf.get(name)
      if (first !== undefined && first !== key)
        say(`its Workflow class ${name} is used under both "${first}" and "${key}": one class, one key`)
      else keyOf.set(name, key)
    })
  }
  for (const key of r.workflowKeys ?? [])
    if (!ID_PATTERN.test(key))
      say(
        `its Workflow key "${key}" does not match ${ID_PATTERN.source}: use lower case letters, digits and -, starting with a letter, at most 32 characters`,
      )
  const tick = r.tick
  if (tick !== undefined && tick !== null) {
    const m = tick.every_minutes
    if (tick.invalid) say('its tick must be { every_minutes, run }')
    else {
      if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > TICK_MINUTES_MAX)
        say(
          `its tick every_minutes ${JSON.stringify(m)} must be a whole number of minutes from 1 to ${TICK_MINUTES_MAX}`,
        )
      if (!tick.run) say('its tick needs a run function')
    }
  }
  return out
}

/** D7, D8: every static refusal over the connectors the reader found, per file and across files. */
export function checkConnectors(raws: RawConnector[], serverVersion: string): string[] {
  const out = raws.flatMap((r) => checkOne(r, serverVersion))
  const named = raws.filter((r) => r.hasDefault && r.kind === 'vibase.connector' && r.version === 1)
  const pairs = <T>(items: T[]): [T, T][] => items.flatMap((a, i) => items.slice(i + 1).map((b): [T, T] => [a, b]))

  const byId = new Map<string, RawConnector[]>()
  for (const r of named) if (typeof r.id === 'string') byId.set(r.id, [...(byId.get(r.id) ?? []), r])
  for (const [id, group] of byId)
    for (const [a, b] of pairs(group)) out.push(`${a.file} and ${b.file} both declare the id "${id}": ids are unique`)

  const byProvider = new Map<string, RawConnector[]>()
  for (const r of named)
    if (r.provider && typeof r.provider.id === 'string')
      byProvider.set(r.provider.id, [...(byProvider.get(r.provider.id) ?? []), r])
  for (const [id, group] of byProvider) {
    for (const [a, b] of pairs(group))
      if (a.provider?.fingerprint !== b.provider?.fingerprint)
        out.push(
          `${a.file} and ${b.file} declare different definitions of provider "${id}": share one defineProvider (put it in a _ folder and import it from both)`,
        )
    const claimed = group.filter(
      (r) =>
        r.receives === undefined || r.receives === null || isWhere((r.receives as { where?: unknown }).where ?? {}),
    )
    for (const [a, b] of pairs(claimed))
      if (claimsIntersect(claimOf(a), claimOf(b)))
        out.push(
          `${a.file} and ${b.file} (provider "${id}") receive the same events: give them a shared receives.where key with disjoint values`,
        )
  }

  const byClass = new Map<string, RawConnector[]>()
  for (const r of named)
    for (const name of new Set((r.workflows ?? []).filter((n): n is string => n !== null)))
      byClass.set(name, [...(byClass.get(name) ?? []), r])
  for (const [name, group] of byClass)
    for (const [a, b] of pairs(group))
      out.push(`${a.file} and ${b.file} both export the Workflow class ${name}: a class name is unique in one Worker`)
  return out
}
