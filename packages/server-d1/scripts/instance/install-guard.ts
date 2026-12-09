// `vibase-server setup` installs, and resumes an unfinished install ([[OPS723]] D1 to D5; [[OPS745]] P1 to P3): the one check for a finished instance, and the two refusals it makes.
// The check takes a SQL reader and the settings record and nothing of setup's, so the installer ([[OPS241]]) can call it. It reads the database only, never the instance's host ([[OPS496]] D4).
// `setup:remote` does not call it ([[OPS723]] D9).
import { OWNERS_SQL } from '@vibase/api'
import type { AuthProvider } from '../setup/better-auth.js'
import { readRemoteLiveSchema, rowsOf, type SqlReader } from './schema-file.js'
import { shellWord } from './shell-word.js'
import { InstanceRefusal, isRefusal, type InstanceSettings, type RunResult } from './types.js'

/** What makes an install finished (D1), as found: at least one of these is non-empty. */
export interface Installed {
  /** Live owner memberships. */
  owners: number
  /** Custom objects (`__c` tables) in the CRM database. */
  objects: string[]
  /** `<table>.<field>__c` columns of the built-ins. */
  fields: string[]
  /** The instance folder's `vibase.schema.json`, when it declares objects or fields ([[DX956]] D4). */
  schemaPath?: string
}

export type GuardRecord = Pick<InstanceSettings, 'control_d1'>

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed')
/** What D1 says of a database that was never migrated: there is no owner in it. */
const UNMIGRATED = /no such table: memberships\b/i

/** Who the cannot-check refusal says does not run, and the permission a 401 or 403 names: `setup`'s by default, the installer's own ([[OPS241]] D4) otherwise. */
export interface CheckWording {
  runs: string
  permission: string
}
const SETUP_WORDING: CheckWording = { runs: 'setup', permission: 'Account / D1 / Edit' }

export const cannotCheck = (read: string, detail: string, w: CheckWording = SETUP_WORDING): InstanceRefusal =>
  new InstanceRefusal(
    `cannot check whether this instance is already installed, so ${w.runs} does not run (nothing was changed): ${read} failed: ${detail}\n(if Cloudflare refused it with HTTP 401 or 403, the token needs ${w.permission})`,
  )

/** One named read of the check: whatever fails it, other than a refusal of its own, is "cannot check" (D2). */
export async function checkedRead<T>(
  read: string,
  run: () => T | Promise<T>,
  wording: CheckWording = SETUP_WORDING,
): Promise<T> {
  try {
    return await run()
  } catch (e) {
    if (isRefusal(e)) throw e
    throw cannotCheck(read, messageOf(e), wording)
  }
}

/** The rows of one `wrangler d1 execute --json` read, or an error carrying what D1 said (an unmigrated database names its missing table) and the end of wrangler's stderr, `redact`ed. */
export function remoteRowsOf(r: RunResult, redact: (text: string) => string): unknown[] {
  let said = ''
  try {
    const rows = rowsOf(r.stdout)
    if (r.status === 0) return rows
  } catch (e) {
    said = e instanceof Error ? e.message : ''
  }
  const detail = [redact(said), redact(r.stderr.trim()).slice(-400)].filter(Boolean).join(' ')
  throw new Error(`exit ${r.status ?? 'none'}: ${detail}`)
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
 * A record with no `control_d1` never finished its install, so its owner does not count (D5); `schemaPath` (the folder's file, when it declares something) counts for every record. Throws the cannot-check refusal.
 */
export async function findInstalled(
  readSql: SqlReader | null,
  record: GuardRecord | null,
  wording: CheckWording = SETUP_WORDING,
  schemaPath?: string,
): Promise<Installed | null> {
  const unfinishedRecord = record !== null && record.control_d1 === undefined
  const owners =
    readSql === null || unfinishedRecord
      ? 0
      : await checkedRead('the owner read (DB: memberships)', () => countOwners(readSql), wording)
  const live =
    readSql === null
      ? null
      : await checkedRead('the custom schema read (DB: sqlite_master)', () => readRemoteLiveSchema(readSql), wording)
  const objects = Object.keys(live?.tables ?? {})
  const fields = Object.entries(live?.builtins ?? {}).flatMap(([table, t]) =>
    t.columns.filter((c) => c.name.endsWith('__c')).map((c) => `${table}.${c.name}`),
  )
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
  /** `--secrets-file` as this run was given it: every command named carries it. */
  paths: { secretsFile?: string }
  /** This package's release, which the folder flow's `npx @vibase/server-d1@<version> init --worker` names. */
  version?: string | null
}

/** [[DX944]] D10: the one way to attach a live instance: an empty folder, `init --worker`, then `npx vibase-server <command>` there. */
const attachLine = (version: string | null | undefined, worker: string, flags: string[] = []): string =>
  ['npx', `@vibase/server-d1@${version ?? '<version>'}`, 'init', '--worker', worker, ...flags].join(' ')

/** The lists are whole, never cut short: they are the names the person has to keep. */
export function foundLines(f: Installed): string[] {
  return [
    ...(f.owners > 0 ? [`an owner (${f.owners} live owner membership${f.owners === 1 ? '' : 's'})`] : []),
    ...(f.objects.length > 0 ? [`custom objects: ${f.objects.join(', ')}`] : []),
    ...(f.fields.length > 0 ? [`custom fields: ${f.fields.join(', ')}`] : []),
    ...(f.schemaPath === undefined ? [] : [`a schema file in the instance folder: ${f.schemaPath}`]),
  ]
}

/** D4, P2: what was found, that setup only installs, and each command only where it accepts this instance. */
export function installedRefusal(f: Installed, c: RefusalContext): string {
  const flags = [...(c.paths.secretsFile === undefined ? [] : ['--secrets-file', shellWord(c.paths.secretsFile)])]
  const command = (...words: string[]) => ['npx', 'vibase-server', ...words]
  const line = (name: string, ...rest: string[]) => [...command(name), ...rest, ...flags].join(' ')
  /** What has to happen before the commands below accept this machine's record. */
  const first: string[] = []
  if (c.record === null)
    first.push(
      `This folder holds no record of the live instance${c.initWritten ? ` (${c.settingsPath} was written by init for a new instance)` : ''}, which the commands below read. First attach the instance in an empty folder (add --schema <path> if it has a custom schema), then run the commands below there:`,
      `  ${attachLine(c.version, c.worker, [...(c.provider === 'clerk' ? ['--env', c.env] : []), ...flags])}`,
    )
  else if (c.record.control_d1 === undefined) {
    const repair =
      f.schemaPath !== undefined && f.objects.length === 0 && f.fields.length === 0
        ? `: setup adds it, but refuses while ${f.schemaPath} declares custom objects or fields: empty its define, run setup again, then restore the file and run the redeploy line below`
        : ''
    first.push(
      `${c.settingsPath} records no control_d1, which the commands below need and only setup adds, with no custom schema${repair}.`,
    )
  }
  return [
    'setup only installs, or resumes an unfinished install, and this instance is installed (nothing was changed). Found:',
    ...foundLines(f).map((l) => `  ${l}`),
    ...first,
    'For the job at hand:',
    '  look at the instance:',
    `    ${line('status')}`,
    "  deploy this package's release:",
    `    ${line('upgrade')}`,
    "  deploy with the folder's schema file (vibase.schema.json):",
    `    ${line('redeploy')}`,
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

export interface ButtonRefusalContext {
  /** The Worker, which is also the env the instance's marker names ([[OPS732]] D4). */
  worker: string
  host: string
  /** This package's release, which the hand-off's `npx @vibase/server-d1@<version> init --worker` names. */
  version?: string | null
  /** Live owner memberships found: with none, `owner-reset` needs the address of an invitation. */
  owners: number
}

/**
 * [[OPS241]] D5: what the Deploy button's installer prints instead of installing. `found` is the lines of the finding (`foundLines`, or the live Worker's version and commit or its differing var names);
 * the commands are only those that accept a button instance once `init --worker` has written its folder: `init --worker`, then `upgrade` and `owner-reset` from that folder. Names only, never a value.
 */
export function buttonInstallRefusal(found: string[], c: ButtonRefusalContext): string {
  return [
    'this repository only installs Vibase, and this instance is installed (or was changed by another command), so this build deploys nothing (nothing was changed). Found:',
    ...found.map((l) => `  ${l}`),
    'To manage it from here on:',
    `  disconnect this repository: Workers & Pages > ${c.worker} > Settings > Builds > Disconnect`,
    '  attach the instance in an empty folder (the CLI writes the whole folder):',
    `    ${attachLine(c.version, c.worker)}`,
    "  then, in that folder, deploy this package's release:",
    '    npx vibase-server upgrade',
    `  Gmail: the owner sets it up on https://${c.host}/app/accounts`,
    '  recover owner access, in that folder:',
    `    npx vibase-server owner-reset${c.owners === 0 ? ' --email <address>' : ''}`,
  ].join('\n')
}
