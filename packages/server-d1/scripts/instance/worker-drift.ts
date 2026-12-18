// Live Worker settings drift ([[OPS927]] D8 to D10, [[OPS960]]): a dashboard change to a Worker setting, caught before a deploy writes over it. Drift is a live value that differs from the last deployed
// value (the committed `wrangler.jsonc` when it is intact; else the next deploy's value) and from the value this deploy would set. An overridable key's drift is refused until it is adopted into the
// overrides file or discarded; a Vibase-owned key's is reported and restored. A folder with no overrides file over an existing Worker keeps the live overridable values on its first deploy (seeding).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Credentials } from '../setup/types.js'
import { CfApiError, LIVE_CONFIG_KEYS, normaliseSetting, readWorkerSettings, type WorkerSettings } from './cf-api.js'
import { canonical, generateCommitted, readBaseline } from './committed-config.js'
import { OVERRIDABLE_KEYS, OVERRIDES_FILE, type Overrides } from './overrides.js'
import { InstanceRefusal, type InstanceSettings } from './types.js'

/** The plain-text vars every deploy stamps on the Worker (the bundle's digest, [[CHN1068]] D10, too); they are not configuration. */
const STAMPED = ['VERSION', 'COMMIT', 'BUNDLE']

/** Configuration compared in one form: each key's normalised value, and each plain-text var as `vars.<NAME>`. */
export type View = Record<string, unknown>

export function configView(config: Record<string, any>): View {
  const view: View = {}
  for (const k of LIVE_CONFIG_KEYS) {
    const v = normaliseSetting(k, config[k])
    if (v !== undefined) view[k] = v
  }
  for (const [name, value] of Object.entries((config.vars ?? {}) as Record<string, unknown>))
    if (!STAMPED.includes(name)) view[`vars.${name}`] = String(value)
  return view
}

export function liveView(live: WorkerSettings): View {
  const view: View = { ...live.config }
  for (const [name, value] of Object.entries(live.plain)) if (!STAMPED.includes(name)) view[`vars.${name}`] = value
  return view
}

export interface DriftEntry {
  key: string
  live: unknown
  next: unknown
}

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b)

/**
 * D8: a key drifts when its live value differs from the baseline (what the last deploy set; with none, the next value) and from the next value. A deliberate edit of the overrides file or an
 * `upgrade`'s compatibility-date move changes the next value, not the live one, so it equals the baseline and is no drift.
 */
export function computeDrift(
  live: View,
  next: View,
  baseline: View | null,
): { overridable: DriftEntry[]; owned: DriftEntry[] } {
  const overridable: DriftEntry[] = []
  const owned: DriftEntry[] = []
  const keys = new Set([...Object.keys(live), ...Object.keys(next), ...Object.keys(baseline ?? {})])
  for (const key of [...keys].sort()) {
    const l = live[key]
    const n = next[key]
    const b = baseline === null ? n : baseline[key]
    if (same(l, n) || same(l, b)) continue
    ;(OVERRIDABLE_KEYS.includes(key) ? overridable : owned).push({ key, live: l, next: n })
  }
  return { overridable, owned }
}

/** What an overrides file says for a key the live Worker has unset (adopting "off"): the value that turns the generated default off. */
const UNSET_AS_OVERRIDE: Record<string, unknown> = {
  observability: { enabled: false },
  logpush: false,
  tail_consumers: [],
  limits: {},
}
const asOverride = (key: string, live: unknown): unknown => (live === undefined ? UNSET_AS_OVERRIDE[key] : live)
const show = (v: unknown, key = ''): string =>
  v === undefined ? (key === 'observability' ? 'disabled' : 'unset') : JSON.stringify(v)

export interface DriftPlan {
  /** The overrides this deploy's config carries: the folder's, with the adopted or seeded live values. */
  overrides: Overrides
  /** The keys to set in the overrides file after the last deploy succeeds (adopted, or seeded into a new file). */
  write: Overrides
  /** Lines for the plan: Vibase-owned drift, and what seeding or adoption does. */
  lines: string[]
  /** No Worker over this name: nothing was compared. */
  noWorker: boolean
  /** [[CHN1068]] D10: the digest of the bundle the live Worker was deployed with (its `BUNDLE` var); `null`: none (no Worker, or one deployed before the stamp). */
  liveBundle: string | null
  /** [[CHN1081]] D9: the live Worker's workflow bindings (binding name to Workflow name); `null`: no Worker. */
  liveWorkflows: Record<string, string> | null
}

export interface DriftInput {
  folderDir: string
  packageDir: string
  /** The settings the deploy's config is generated from. */
  settings: InstanceSettings
  /** The folder's overrides as read (`{}` when the file is absent). */
  overrides: Overrides
  creds: Credentials
  fetch: typeof fetch
  adopt: boolean
  discard: boolean
  /** A read the caller already made (`setup` reads the Worker once). `null`: there is no Worker. */
  live?: WorkerSettings | null
  /** [[OPS1044]] D7 (1044.27): a Workers Build (`WORKERS_CI`) has no flag to answer with: a refusal names the line to commit in the overrides file instead. */
  build?: boolean
}

/** The live Worker's settings for a drift read; an unreadable answer is a refusal (the check cannot be skipped silently). */
export async function readLive(creds: Credentials, worker: string, f: typeof fetch): Promise<WorkerSettings | null> {
  try {
    return await readWorkerSettings(creds, worker, f)
  } catch (e) {
    if (!(e instanceof CfApiError)) throw e
    throw new InstanceRefusal(
      `cannot read the live Worker's settings (HTTP ${e.status}) to check them for changes made outside this folder: check the Cloudflare token's Workers Scripts read access, then run the command again`,
    )
  }
}

/** The usage refusal of both flags together. */
export function checkDriftFlags(adopt: boolean, discard: boolean, usage: string): void {
  if (adopt && discard)
    throw new InstanceRefusal(`--adopt-drift and --discard-drift cannot be used together: choose one; ${usage}`)
}

const overridesExist = (folderDir: string): boolean => existsSync(join(folderDir, OVERRIDES_FILE))

/** The comparison alone: no flag applied, nothing refused. `status` reads it. */
export function readDrift(
  o: Pick<DriftInput, 'folderDir' | 'packageDir' | 'settings' | 'overrides'>,
  live: WorkerSettings,
) {
  const next = generateCommitted(o.packageDir, o.settings, o.overrides)
  const baselineConfig = readBaseline(o.folderDir)
  const { overridable, owned } = computeDrift(
    liveView(live),
    configView(next),
    baselineConfig === null ? null : configView(baselineConfig),
  )
  // D10: the live overridable keys that differ from what the generated config sets with no overrides at all.
  const defaults = configView(generateCommitted(o.packageDir, o.settings, {}))
  const lv = liveView(live)
  const seed: Overrides = {}
  for (const key of OVERRIDABLE_KEYS) if (!same(lv[key], defaults[key])) seed[key] = asOverride(key, lv[key])
  return { overridable, owned, seed, hasBaseline: baselineConfig !== null }
}

const ownedLine = (e: DriftEntry): string =>
  `drift: ${e.key}: live ${show(e.live, e.key)}, this deploy ${show(e.next, e.key)} (Vibase-owned: this deploy restores it)`

/** D9, D10: for a run that will deploy. Throws the refusal (exit 2) when an overridable key drifted and neither flag was given. */
export async function planDrift(o: DriftInput): Promise<DriftPlan> {
  const live = o.live !== undefined ? o.live : await readLive(o.creds, o.settings.worker, o.fetch)
  return {
    ...(await planDriftOf(o, live)),
    liveBundle: live?.plain.BUNDLE ?? null,
    liveWorkflows: live?.workflows ?? null,
  }
}

async function planDriftOf(
  o: DriftInput,
  live: WorkerSettings | null,
): Promise<Omit<DriftPlan, 'liveBundle' | 'liveWorkflows'>> {
  if (live === null) return { overrides: o.overrides, write: {}, lines: [], noWorker: true }
  const d = readDrift(o, live)
  const lines = d.owned.map(ownedLine)
  // D10 (revised): no overrides file yet over an existing Worker: its live overridable values are kept, never refused.
  if (!overridesExist(o.folderDir)) {
    const keys = Object.keys(d.seed)
    if (keys.length > 0)
      lines.push(`overrides: no ${OVERRIDES_FILE} yet: this deploy keeps the live value of ${keys.join(', ')}`)
    return { overrides: { ...o.overrides, ...d.seed }, write: d.seed, lines, noWorker: false }
  }
  if (d.overridable.length === 0) return { overrides: o.overrides, write: {}, lines, noWorker: false }
  if (o.adopt) {
    const write: Overrides = {}
    for (const e of d.overridable) write[e.key] = asOverride(e.key, e.live)
    lines.push(
      ...d.overridable.map(
        (e) => `adopt: ${e.key}: keeps the live value ${show(e.live, e.key)} (was ${show(e.next, e.key)})`,
      ),
    )
    return { overrides: { ...o.overrides, ...write }, write, lines, noWorker: false }
  }
  if (o.discard) {
    lines.push(
      ...d.overridable.map(
        (e) => `discard: ${e.key}: this deploy sets ${show(e.next, e.key)} over the live ${show(e.live, e.key)}`,
      ),
    )
    return { overrides: o.overrides, write: {}, lines, noWorker: false }
  }
  if (o.build)
    throw new InstanceRefusal(
      [
        `Worker settings were changed outside this repository (the dashboard or wrangler); this deploy would overwrite them (nothing was deployed):`,
        ...d.overridable.map((e) => `  ${e.key}: live ${show(e.live, e.key)}, this deploy ${show(e.next, e.key)}`),
        ...lines.map((l) => `  ${l}`),
        `to keep the live value, commit this in ${OVERRIDES_FILE} and push:`,
        ...d.overridable.map((e) => `  ${JSON.stringify(e.key)}: ${JSON.stringify(asOverride(e.key, e.live))}`),
        'or undo the change in the dashboard to drop it',
      ].join('\n'),
    )
  throw new InstanceRefusal(
    [
      `Worker settings were changed outside this folder (the dashboard or wrangler); this deploy would overwrite them:`,
      ...d.overridable.map((e) => `  ${e.key}: live ${show(e.live, e.key)}, this deploy ${show(e.next, e.key)}`),
      ...lines.map((l) => `  ${l}`),
      `run again with --adopt-drift to keep the live value (it is written to ${OVERRIDES_FILE}), or --discard-drift to deploy over it`,
    ].join('\n'),
  )
}

/**
 * [[OPS1044]] D5 (a): the keys in which the Worker this folder would deploy differs from the live one and that are not drift, so a deploy on a current build still has something to do. Drift (a live value that is not what the last deploy set) is
 * not a change: a deploy reports and restores it only when it runs anyway. With no baseline (a button clone has no committed file, so nothing says what was last deployed) every difference counts; with no overrides file the live
 * overridable values are kept, as `planDrift` does, so they are no difference.
 */
export function workerConfigChanged(
  o: Pick<DriftInput, 'folderDir' | 'packageDir' | 'settings' | 'overrides'>,
  live: WorkerSettings,
): string[] {
  const d = readDrift(o, live)
  const overrides = overridesExist(o.folderDir) ? o.overrides : { ...o.overrides, ...d.seed }
  const next = configView(generateCommitted(o.packageDir, o.settings, overrides))
  const baseline = readBaseline(o.folderDir)
  const base = baseline === null ? null : configView(baseline)
  const lv = liveView(live)
  const keys = new Set([...Object.keys(lv), ...Object.keys(next)])
  return [...keys].filter((k) => !same(lv[k], next[k]) && (base === null || same(lv[k], base[k]))).sort()
}

/** `status`'s lines (read-only): the same comparison, reported and never refused. */
export function driftStatusLines(
  o: Pick<DriftInput, 'folderDir' | 'packageDir' | 'settings' | 'overrides'>,
  live: WorkerSettings | null,
): string[] {
  if (live === null) return ['worker settings: no Worker to compare']
  const d = readDrift(o, live)
  if (!overridesExist(o.folderDir)) {
    const keys = Object.keys(d.seed)
    return [
      `worker settings: no ${OVERRIDES_FILE} yet: the first deploy keeps ${keys.length === 0 ? 'the live values (none differ from the defaults)' : `these live values: ${keys.map((k) => `${k} ${show(d.seed[k], k)}`).join('; ')}`}`,
      ...d.owned.map(ownedLine),
    ]
  }
  if (d.overridable.length + d.owned.length === 0) return ['worker settings: no drift']
  return [
    ...(d.overridable.length > 0
      ? [
          `worker settings: drift in ${d.overridable.map((e) => e.key).join(', ')} (a deploy refuses unless run with --adopt-drift or --discard-drift)`,
          ...d.overridable.map((e) => `  ${e.key}: live ${show(e.live, e.key)}, next deploy ${show(e.next, e.key)}`),
        ]
      : ['worker settings: no drift in the overridable keys']),
    ...d.owned.map(ownedLine),
  ]
}
