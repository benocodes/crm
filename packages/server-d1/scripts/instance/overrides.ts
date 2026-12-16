// The user's Worker settings ([[OPS927]] D1 to D3): the overridable keys, the check an overrides object passes before any write, and the parse of the overrides file.
import { type ParseError, parse } from 'jsonc-parser'
import { InstanceRefusal } from './types.js'

/** D2: the keys the user owns; every other key of the generated config is Vibase-owned. The one definition: the merge, the installer and the release template check all read it. */
export const OVERRIDABLE_KEYS: readonly string[] = ['observability', 'logpush', 'tail_consumers', 'limits']
/** D5: the overrides file's name, at the folder root (the Deploy button's clone is one). */
export const OVERRIDES_FILE = 'wrangler.overrides.jsonc'

export type Overrides = Record<string, unknown>

/** The keys the generated config sets (the base config's and the settings'), named in the refusal's reason. */
export const VIBASE_OWNED_KEYS: readonly string[] = [
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'placement',
  'routes',
  'route',
  'workers_dev',
  'preview_urls',
  'vars',
  'triggers',
  'assets',
  'rules',
  'workflows',
  'd1_databases',
  'r2_buckets',
  'preserve_file_names',
  'ratelimits',
  'send_email',
  'services',
]

/** D1: an overrides object holding any key off the allowlist is refused (an `InstanceRefusal`, exit 2), naming the key and why. */
export function checkOverrides(overrides: unknown, from: string): Overrides {
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides))
    throw new InstanceRefusal(`cannot read ${from}: it is not a JSONC object`)
  for (const key of Object.keys(overrides)) {
    if (OVERRIDABLE_KEYS.includes(key)) continue
    const why = VIBASE_OWNED_KEYS.includes(key)
      ? 'Vibase-owned: it is generated from the instance settings'
      : `not an overridable key; the overridable keys are ${OVERRIDABLE_KEYS.join(', ')}`
    throw new InstanceRefusal(`${from}: ${key} is ${why}`)
  }
  return overrides as Overrides
}

/** The overrides file's text (JSONC, trailing commas allowed, as the button's manifest is read), checked. */
export function parseOverrides(text: string, from: string): Overrides {
  const errors: ParseError[] = []
  const root = parse(text, errors, { allowTrailingComma: true }) as unknown
  if (errors.length > 0) throw new InstanceRefusal(`cannot read ${from}: it is not a JSONC object`)
  return checkOverrides(root, from)
}

/** [[OPS927]] D5: the text a command creates the overrides file with; the release template's `wrangler.overrides.jsonc` holds the same text (a test pins it). */
export const OVERRIDES_TEMPLATE_TEXT = `// Your own Worker settings. Vibase generates the rest of the Worker's configuration and keeps it current on every deploy;
// the keys below are the ones you own, and a value here replaces Vibase's whole. Any other key is refused.
// Overridable keys: observability, logpush, tail_consumers, limits.
// See "Your own Worker settings" in the Deploy button page of the Vibase docs.
{}
`
