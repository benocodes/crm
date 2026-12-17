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
  [key: string]: unknown
}

/** D7: the id rule of a connector and of a provider. */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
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
    for (const name of r.workflows) {
      if (name === null) say('its workflows must be classes, each under a name')
      else if ((CORE_WORKFLOW_CLASSES as readonly string[]).includes(name))
        say(`its Workflow class ${name} is core's: rename it`)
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
