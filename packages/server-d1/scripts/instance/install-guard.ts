// `vibase-server setup` installs, and resumes an unfinished install ([[OPS723]] D1 to D5; [[OPS745]] P1 to P3): the one check for a finished instance, and the two refusals it makes.
// The check takes a SQL reader and the settings record and nothing of setup's, so the installer ([[OPS241]]) can call it. It reads the database only, never the instance's host ([[OPS496]] D4).
// `setup:remote` does not call it ([[OPS723]] D9).
import { OWNERS_SQL } from '@vibase/api'
import type { AuthProvider } from '../setup/better-auth.js'
import { readRemoteLiveSchema, type SqlReader } from './schema-file.js'
import { shellWord } from './shell-word.js'
import { InstanceRefusal, isRefusal, type InstanceSettings } from './types.js'

/** What makes an install finished (D1), as found: at least one of these is non-empty. */
export interface Installed {
  /** Live owner memberships. */
  owners: number
  /** Custom objects (`__c` tables) in the CRM database. */
  objects: string[]
  /** `<table>.<field>__c` columns of the built-ins. */
  fields: string[]
  /** The schema file the settings record names. */
  schemaPath?: string
}

export type GuardRecord = Pick<InstanceSettings, 'control_d1' | 'schema'>

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed')
/** What D1 says of a database that was never migrated: there is no owner in it. */
const UNMIGRATED = /no such table: memberships\b/i

export const cannotCheck = (read: string, detail: string): InstanceRefusal =>
  new InstanceRefusal(
    `cannot check whether this instance is already installed, so setup does not run (nothing was changed): ${read} failed: ${detail}\n(if Cloudflare refused it with HTTP 401 or 403, the token needs Account / D1 / Edit)`,
  )

/** One named read of the check: whatever fails it, other than a refusal of its own, is "cannot check" (D2). */
export async function checkedRead<T>(read: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    if (isRefusal(e)) throw e
    throw cannotCheck(read, messageOf(e))
  }
}

async function countOwners(readSql: SqlReader): Promise<number> {
  let rows: unknown[]
  try {
    rows = await readSql(OWNERS_SQL)
  } catch (e) {
    if (!isRefusal(e) && UNMIGRATED.test(messageOf(e))) return 0
    throw e
  }
  const count = (rows[0] as { owners?: unknown } | undefined)?.owners
  if (typeof count !== 'number') throw new Error('the answer holds no count')
  return count
}

/**
 * What makes this install finished, or `null` when it is not (D1). `readSql` reads the CRM database; `null`: there is none yet. `record` is the full settings record, `null` when there is none.
 * A record with no `control_d1` never finished its install, so its owner does not count (D5); the schema counts for every record. Throws the cannot-check refusal.
 */
export async function findInstalled(readSql: SqlReader | null, record: GuardRecord | null): Promise<Installed | null> {
  const unfinishedRecord = record !== null && record.control_d1 === undefined
  const owners =
    readSql === null || unfinishedRecord
      ? 0
      : await checkedRead('the owner read (DB: memberships)', () => countOwners(readSql))
  const live =
    readSql === null
      ? null
      : await checkedRead('the custom schema read (DB: sqlite_master)', () => readRemoteLiveSchema(readSql))
  const objects = Object.keys(live?.tables ?? {})
  const fields = Object.entries(live?.builtins ?? {}).flatMap(([table, t]) =>
    t.columns.filter((c) => c.name.endsWith('__c')).map((c) => `${table}.${c.name}`),
  )
  const schemaPath = record?.schema
  if (owners === 0 && objects.length === 0 && fields.length === 0 && schemaPath === undefined) return null
  return { owners, objects, fields, ...(schemaPath === undefined ? {} : { schemaPath }) }
}

export interface RefusalContext {
  env: string
  provider: AuthProvider
  apiHost: string
  worker: string
  record: GuardRecord | null
  settingsPath: string
  /** The settings file on disk is `init`'s, which is no record. */
  initWritten: boolean
  /** `--settings` and `--secrets-file` as this run was given them: every command named carries them. */
  paths: { settings?: string; secretsFile?: string }
}

/** The lists are whole, never cut short: they are the names the person has to keep. */
function found(f: Installed): string[] {
  return [
    ...(f.owners > 0 ? [`an owner (${f.owners} live owner membership${f.owners === 1 ? '' : 's'})`] : []),
    ...(f.objects.length > 0 ? [`custom objects: ${f.objects.join(', ')}`] : []),
    ...(f.fields.length > 0 ? [`custom fields: ${f.fields.join(', ')}`] : []),
    ...(f.schemaPath === undefined ? [] : [`a recorded schema file: ${f.schemaPath}`]),
  ]
}

/** D4, P2: what was found, that setup only installs, and each command only where it accepts this instance. */
export function installedRefusal(f: Installed, c: RefusalContext): string {
  const flags = [
    ...(c.paths.settings === undefined ? [] : ['--settings', shellWord(c.paths.settings)]),
    ...(c.paths.secretsFile === undefined ? [] : ['--secrets-file', shellWord(c.paths.secretsFile)]),
  ]
  const command = (...words: string[]) => ['vibase-server', ...words, '--env', c.env]
  const line = (name: string, ...rest: string[]) => [...command(name), ...rest, ...flags].join(' ')
  const schemaPath = f.schemaPath === undefined ? '<path>' : shellWord(f.schemaPath)
  /** What has to happen before the commands below accept this machine's record. */
  const first: string[] = []
  if (c.record === null)
    first.push(
      `This machine has no settings record of the instance, which the commands below read. First ${c.initWritten ? `move ${c.settingsPath} aside (init wrote it), then ` : ''}write one (add --schema <path> if the instance has a custom schema):`,
      `  ${['vibase-server', 'link', '--worker', c.worker, '--env', c.env, ...flags].join(' ')}`,
    )
  else if (c.record.control_d1 === undefined) {
    const repair =
      f.schemaPath !== undefined && f.objects.length === 0 && f.fields.length === 0
        ? `: remove "schema" from ${c.settingsPath}, run setup again, then run the redeploy --schema line below`
        : ''
    first.push(
      `${c.settingsPath} records no control_d1, which the commands below need and only setup adds, with no custom schema${repair}.`,
    )
  }
  return [
    'setup only installs, or resumes an unfinished install, and this instance is installed (nothing was changed). Found:',
    ...found(f).map((l) => `  ${l}`),
    ...first,
    'For the job at hand:',
    '  look at the instance:',
    `    ${line('status')}`,
    "  deploy this package's release:",
    `    ${line('upgrade')}`,
    '  deploy with a schema file:',
    `    ${line('redeploy', '--schema', schemaPath)}`,
    ...(c.provider === 'clerk'
      ? []
      : ['  move to another host:', `    ${line('change-host', '--api-host', '<host>')}`]),
    c.provider === 'none'
      ? '  Gmail: Gmail is set at install only on --auth none'
      : `  Gmail: the owner sets it up on https://${c.apiHost}/app/accounts`,
    // With no owner `owner-reset` issues an invitation, and needs the address.
    ...(c.provider === 'better-auth'
      ? ['  recover owner access:', `    ${line('owner-reset', ...(f.owners === 0 ? ['--email', '<address>'] : []))}`]
      : []),
  ].join('\n')
}
