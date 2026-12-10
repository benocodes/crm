// `vibase-server init` ([[OPS494]], [[DX956]] D7 to D10): in an empty folder, asks for (or takes as flags) the instance's name, host, owner email, auth and email providers, then writes the machine secrets file (generated
// secrets in, an empty line for every value only the person can supply, never overwritten), `vibase.json`, an empty `vibase.schema.json`, `.gitignore` and `package.json` (the exact pin), and installs.
// `--from <env>` moves an instance this machine manages into the folder; in a Vibase folder (a clone) it sets up this machine. Local only: nothing here touches Cloudflare, Google or Clerk, and it never runs git.
import * as fs from 'node:fs'
import { basename, join } from 'node:path'
import { agentFilesToWrite } from './agent-files.js'
import { folderConflicts } from './empty-folder.js'
import { FOLDER_SCHEMA_FILE } from './folder.js'
import { folderPackageName, isVibaseFolder, writeFolderBasics, PACKAGE_JSON } from './folder-package.js'
import { runInitWorker } from './init-worker.js'
import { setUpThisMachine } from './init-existing.js'
import { moveInto } from './init-from.js'
import { EXIT_DONE, EXIT_REFUSED, installFolder, nextLines, pinFor } from './init-install.js'
import { getPkgManager } from './package-manager.js'
import { createSecretsFile } from './secrets-file.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { parseArgs } from 'node:util'
import { CALLBACK_PATH, isValidPushVar, normaliseInvitationEmail } from '@vibase/api'
import {
  apiHostProblem,
  authProblem,
  checkNameLengths,
  derivedNames,
  emailProblem,
  envNameProblem,
} from '../setup/args.js'
import { newAuthSecret, type AuthProvider } from '../setup/better-auth.js'
import { newInstanceKey } from '../setup/instance-keys.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { defaultSecretsPath } from './secrets.js'
import { createFileExclusive, initSettingsText, SETTINGS_FILE } from './settings.js'
import { InstanceRefusal, isRefusal, type InstanceDeps } from './types.js'

export const USAGE =
  'usage: vibase-server init [--env <name>] [--api-host <host> | --workers-dev] [--owner-email <email>] [--auth better-auth|clerk|none] [--transactional-email-from <address>] [--email gmail|none] [--gcp-project <id>] [--package <spec>] [--secrets-file <path>] [--yes]  |  init --from <env> [--package <spec>] [--yes]  |  init --worker <name> [--env <name>] [--schema <path>] [--package <spec>] [--secrets-file <path>] [--dry-run] [--yes]'

export interface InitInputs {
  env: string
  /** `null`: `--workers-dev`, the host derived at setup. */
  apiHost: string | null
  ownerEmail?: string
  auth: AuthProvider
  gmail: boolean
  gcpProject?: string
}

const SENDER_FLAG = 'transactional-email-from'

/** `--email`: a comma-separated list of `gmail`, or `none`. */
function emailProvidersProblem(v: string): { gmail: boolean } | string {
  const parts = v.split(',').map((p) => p.trim())
  if (parts.length === 1 && parts[0] === 'none') return { gmail: false }
  if (parts.every((p) => p === 'gmail')) return { gmail: true }
  return `--email ${v}: expected gmail (more are coming) or none`
}
/** The derived names are setup's: the Workflow's is the longest of the four, so the env is judged against all five ([[OPS262]] D5). */
function envLengthProblem(env: string): string | null {
  try {
    checkNameLengths(Object.values(derivedNames(env)))
    return null
  } catch (e) {
    return `--env ${env}: ${(e as Error).message}`
  }
}

export { createSecretsFile, type FileOps } from './secrets-file.js'

export interface Generated {
  authSecret: string
  credentialsKey: string
  oauthStateSecret: string
}
export const generate = (): Generated => ({
  authSecret: newAuthSecret(),
  credentialsKey: newInstanceKey(),
  oauthStateSecret: newInstanceKey(),
})

/** The file's text ([[OPS494]] D4): groups by choice, each value under a one-line comment; supplied values are empty assignments. */
export function buildSecretsText(i: InitInputs, g: Generated): string {
  const host = i.apiHost ?? `vb-${i.env}.<your workers.dev subdomain>.workers.dev`
  const L: string[] = [
    `# Secrets for the Vibase instance "${i.env}" (${host}). Fill in the empty values, then run the setup command init printed. Mode 600: keep it private.`,
    '',
    '# Cloudflare: the account to deploy to, and an API token for it (its scopes are in the @vibase/server-d1 README).',
    'CLOUDFLARE_ACCOUNT_ID=',
    'CLOUDFLARE_API_TOKEN=',
  ]
  const google = (id: string, secret: string, uri: string) => [
    `# A Google Web OAuth client; add the redirect URI ${uri}. The id ends .apps.googleusercontent.com, the secret starts GOCSPX-.`,
    `${id}=`,
    `${secret}=`,
  ]
  if (i.auth === 'better-auth')
    L.push(
      '',
      '# Better Auth: signs sessions. Generated; never replace it (a new value signs everyone out).',
      `AUTH_SECRET=${g.authSecret}`,
      '',
      '# Google sign-in (optional; both values or neither).',
      ...google('AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET', `https://${host}/auth/callback/google`),
    )
  if (i.auth === 'clerk')
    L.push(
      '',
      "# Clerk: this instance's keys, from the Clerk dashboard's API keys page.",
      'CLERK_SECRET_KEY=',
      'CLERK_PUBLISHABLE_KEY=',
    )
  L.push(
    '',
    '# Encrypts stored credentials (connected mailboxes, webhook and connector secrets). Generated; back it up (losing it makes them unreadable) and never replace it.',
    `CREDENTIALS_KEY=${g.credentialsKey}`,
    '# Signs account connect flows. Generated.',
    `OAUTH_STATE_SECRET=${g.oauthStateSecret}`,
  )
  if (i.gmail) {
    const p = i.gcpProject ?? '<project-id>'
    const push = [
      `GMAIL_TOPIC_NAME=projects/${p}/topics/gmail.watch.${i.env}`,
      `GMAIL_PUSH_SUBSCRIPTION=projects/${p}/subscriptions/gmail.push.${i.env}`,
      `GMAIL_PUSH_SERVICE_ACCOUNT=gmail-push@${p}.iam.gserviceaccount.com`,
    ]
    L.push(
      '',
      '# Gmail stays off until both Google client values are set. The sign-in client is fine: add the Gmail redirect URI to it.',
      ...google('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', `https://${host}${CALLBACK_PATH}`),
      '',
      i.gcpProject
        ? '# Live Gmail push (optional), from the Google Cloud project given to init.'
        : '# Live Gmail push (optional): replace <project-id> and uncomment all three.',
      ...push.map((l) => (i.gcpProject ? l : `# ${l}`)),
    )
  }
  return `${L.join('\n')}\n`
}

const shellWord = (v: string): string => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`)

export async function runInit(argv: string[], deps: InstanceDeps): Promise<number> {
  try {
    return await init(argv, deps)
  } catch (e) {
    if (!isRefusal(e)) throw e
    deps.err(`vibase-server init: ${(e as Error).message}`)
    return EXIT_REFUSED
  }
}

/** A judged input: the problem to print, or the value. */
type Judged<T> = { problem: string } | { ok: T }
const judged = <T>(problem: string | null, ok: () => T): Judged<T> => (problem ? { problem } : { ok: ok() })
type Aborted = typeof ABORTED
const ABORTED = Symbol('aborted')

async function init(argv: string[], deps: InstanceDeps): Promise<number> {
  let v: ReturnType<typeof parseArgs>['values']
  try {
    v = parseArgs({
      args: argv.filter((a) => a !== '--'),
      options: {
        env: { type: 'string' },
        'api-host': { type: 'string' },
        'workers-dev': { type: 'boolean' },
        'owner-email': { type: 'string' },
        auth: { type: 'string' },
        [SENDER_FLAG]: { type: 'string' },
        email: { type: 'string' },
        'gcp-project': { type: 'string' },
        from: { type: 'string' },
        worker: { type: 'string' },
        schema: { type: 'string' },
        'dry-run': { type: 'boolean' },
        package: { type: 'string' },
        'secrets-file': { type: 'string' },
        yes: { type: 'boolean', short: 'y' },
      },
      strict: true,
    }).values
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
  }
  const flag = (k: string) => v[k] as string | undefined
  const terminal = deps.question.interactive

  // D7: the current folder only. A Vibase folder is checked first (a clone: set this machine up); an empty one takes a mode; anything else is refused with nothing written.
  const MODE_FLAGS = [
    'env',
    'api-host',
    'workers-dev',
    'owner-email',
    'auth',
    SENDER_FLAG,
    'email',
    'gcp-project',
    'from',
    'worker',
    'schema',
    'dry-run',
    'package',
  ]
  if (isVibaseFolder(deps.cwd)) {
    const given = MODE_FLAGS.filter((k) => v[k] !== undefined)
    if (given.length > 0)
      throw new InstanceRefusal(
        `${deps.cwd} is already an instance folder: init here sets this machine up and takes only --secrets-file (not ${given.map((k) => `--${k}`).join(', ')})`,
      )
    return setUpThisMachine(
      argv.filter((a) => a !== '--'),
      flag('secrets-file'),
      deps,
    )
  }
  const conflicts = folderConflicts(deps.cwd)
  if (conflicts.length > 0)
    throw new InstanceRefusal(
      `${deps.cwd} is not empty (${conflicts.join(', ')}): run init in an empty folder (a new instance or --from), or in an instance folder to set this machine up; nothing was written`,
    )
  // [[DX968]] D4: an existing instance's sender comes from its source (D5), and is changed in the file.
  if (flag(SENDER_FLAG) !== undefined && (flag('from') !== undefined || flag('worker') !== undefined))
    throw new InstanceRefusal(
      `--${SENDER_FLAG} is for a new instance only: run without it, then edit ${SETTINGS_FILE} (transactional_email.from); ${USAGE}`,
    )
  if (flag('from') !== undefined) {
    const others = MODE_FLAGS.filter((k) => k !== 'from' && k !== 'package' && v[k] !== undefined)
    if (flag('secrets-file') !== undefined) others.push('secrets-file')
    if (others.length > 0)
      throw new InstanceRefusal(
        `--from moves an existing instance and takes only --package and --yes (not ${others.map((k) => `--${k}`).join(', ')}); ${USAGE}`,
      )
    return moveInto({ package: flag('package'), yes: v.yes === true }, flag('from')!, deps)
  }
  if (flag('worker') !== undefined) {
    // [[DX956]] D10: the Worker's own record decides the rest; what a new instance asks for is refused, not ignored.
    const WORKER_FLAGS = ['worker', 'env', 'schema', 'package', 'dry-run', 'secrets-file', 'yes']
    const others = [...MODE_FLAGS, 'secrets-file'].filter((k) => !WORKER_FLAGS.includes(k) && v[k] !== undefined)
    if (others.length > 0)
      throw new InstanceRefusal(
        `--worker attaches an instance that is already deployed and takes only --env, --schema, --package, --secrets-file, --dry-run and --yes (not ${others.map((k) => `--${k}`).join(', ')}); ${USAGE}`,
      )
    return runInitWorker(
      {
        worker: flag('worker')!,
        env: flag('env'),
        schema: flag('schema'),
        secretsFile: flag('secrets-file'),
        package: flag('package'),
        dryRun: v['dry-run'] === true,
        yes: v.yes === true,
      },
      deps,
    )
  }
  const onlyWorker = ['schema', 'dry-run'].filter((k) => v[k] !== undefined)
  if (onlyWorker.length > 0)
    throw new InstanceRefusal(`${onlyWorker.map((k) => `--${k}`).join(', ')} only apply with --worker; ${USAGE}`)

  // One input: from its flag (a bad value is a refusal naming it), else asked on a terminal (a bad answer prints the rule and asks again), else its default or a refusal.
  async function input<T>(o: {
    flag: string
    prompt: string
    judge: (value: string) => Judged<T>
    fallback?: () => T | undefined
    /** Answers an empty reply on a terminal only (a run with no terminal must still be told the flag). */
    promptDefault?: () => T | undefined
    optional?: boolean
  }): Promise<T | Aborted> {
    const given = flag(o.flag)
    const check = o.judge
    if (given !== undefined) {
      const r = check(given)
      if ('problem' in r) throw new InstanceRefusal(r.problem)
      return r.ok
    }
    if (terminal) {
      for (;;) {
        const a = await deps.question.ask(o.prompt)
        if (a === null) return ABORTED
        const t = a.trim()
        if (t === '') {
          const f = o.fallback?.() ?? o.promptDefault?.()
          if (f !== undefined) return f
          if (o.optional) return undefined as T
          deps.err(`--${o.flag} is required`)
          continue
        }
        const r = check(t)
        if ('problem' in r) {
          deps.err(r.problem)
          continue
        }
        return r.ok
      }
    }
    const f = o.fallback?.()
    if (f !== undefined) return f
    if (o.optional) return undefined as T
    throw new InstanceRefusal(`--${o.flag} is required (no terminal to ask on); ${USAGE}`)
  }
  const bail = () => {
    deps.out(ABORT_LINE)
    return EXIT_DONE
  }

  // D8: the prompt's default is the folder's name when that is a valid instance name.
  const folderName = basename(deps.cwd)
  const folderEnv =
    envNameProblem(folderName) === null && envLengthProblem(folderName) === null ? folderName : undefined
  const env = await input<string>({
    flag: 'env',
    prompt: `instance name (lower-case letters, digits, dashes)${folderEnv ? ` [${folderEnv}]` : ''}: `,
    judge: (x) => judged(envNameProblem(x) ?? envLengthProblem(x), () => x),
    promptDefault: () => folderEnv,
  })
  if (env === ABORTED) return bail()
  // [[DX956]] interim: `--workers-dev` records the choice instead of a host (a workers.dev host is derived from the account's subdomain at setup, [[OPS308]]).
  const workersDev = v['workers-dev'] === true
  if (workersDev && flag('api-host') !== undefined)
    throw new InstanceRefusal(`--api-host and --workers-dev are exclusive: give exactly one; ${USAGE}`)
  const apiHost = workersDev
    ? null
    : await input<string>({
        flag: 'api-host',
        prompt: 'API host (a domain on your Cloudflare account, e.g. crm.example.com): ',
        judge: (x) => judged(apiHostProblem(x), () => x),
      })
  if (apiHost === ABORTED) return bail()
  // Owner email follows the auth choice ([[OPS494]] D1): optional only when `--auth none` is given; asked before auth is, it is otherwise required.
  const ownerOptional = flag('auth') === 'none'
  const ownerEmail = await input<string | undefined>({
    flag: 'owner-email',
    prompt: `owner email${ownerOptional ? ' (optional)' : ''}: `,
    judge: (x) => judged(emailProblem(x), () => x),
    optional: ownerOptional,
  })
  if (ownerEmail === ABORTED) return bail()
  const auth = await input<AuthProvider>({
    flag: 'auth',
    prompt: 'auth provider (better-auth, clerk, none) [better-auth]: ',
    judge: (x) => judged(authProblem(x), () => x as AuthProvider),
    fallback: () => 'better-auth',
  })
  if (auth === ABORTED) return bail()
  if (ownerEmail === undefined && auth !== 'none')
    throw new InstanceRefusal(`--owner-email is required with --auth ${auth} (the first owner is invited); ${USAGE}`)
  // [[DX968]] D4: one optional question, on Better Auth only, once the auth choice is known; blank (or no terminal and no flag) leaves email off.
  if (auth !== 'better-auth' && flag(SENDER_FLAG) !== undefined)
    throw new InstanceRefusal(
      `--${SENDER_FLAG} only applies with --auth better-auth: transactional email is sent by Better Auth sign-in; on Clerk, Clerk sends its own mail`,
    )
  const sender =
    auth === 'better-auth'
      ? await input<string | undefined>({
          flag: SENDER_FLAG,
          prompt:
            'Sender address for invitations and password resets (blank: email off; the domain must be onboarded in Cloudflare Email Service): ',
          judge: (x) => {
            const from = normaliseInvitationEmail(x)
            return from === null
              ? { problem: `--${SENDER_FLAG} must be a bare email address such as invites@example.com` }
              : { ok: from }
          },
          optional: true,
        })
      : undefined
  if (sender === ABORTED) return bail()
  const mail = await input<{ gmail: boolean }>({
    flag: 'email',
    prompt: 'email providers (gmail, none) [gmail]: ',
    judge: (x) => {
      const r = emailProvidersProblem(x)
      return typeof r === 'string' ? { problem: r } : { ok: r }
    },
    fallback: () => ({ gmail: true }),
  })
  if (mail === ABORTED) return bail()
  const gcpProject = flag('gcp-project')
  if (gcpProject !== undefined) {
    if (!mail.gmail) throw new InstanceRefusal('--gcp-project only applies with Gmail (--email gmail)')
    const probe = `projects/${gcpProject}/topics/x`
    if (!isValidPushVar('GMAIL_TOPIC_NAME', probe))
      throw new InstanceRefusal(`--gcp-project ${gcpProject}: not a Google Cloud project id`)
  }
  const transactional_email = sender === undefined ? undefined : { from: sender }
  const inputs: InitInputs = { env, apiHost, ownerEmail, auth, gmail: mail.gmail, gcpProject }

  // Every refusal runs before the summary and the question.
  const path = flag('secrets-file') ?? defaultSecretsPath(deps.env, deps.homedir, env)
  if (exists(path)) throw new InstanceRefusal(`${path} already exists: edit it instead (init never overwrites a file)`)
  const pin = pinFor(deps, flag('package'))
  const dir = deps.cwd
  const pm = getPkgManager(deps.env.npm_config_user_agent, dir, 'agent')
  const settingsPath = join(dir, SETTINGS_FILE)
  const schemaPath = join(dir, FOLDER_SCHEMA_FILE)

  deps.out(`init: will write ${path}`)
  deps.out(`init: will write ${settingsPath}`)
  deps.out(`init: will write ${schemaPath} (the empty declaration)`)
  deps.out(`init: will write ${join(dir, '.gitignore')} (or add its missing lines) and ${join(dir, PACKAGE_JSON)}`)
  // [[DX958]] D5: a file of the person's of either name stays, and is neither planned nor reported as written.
  const agentFiles = agentFilesToWrite(dir).map((f) => join(dir, f))
  for (const f of agentFiles) deps.out(`init: will write ${f}`)
  deps.out(`init: will install with ${pm}`)
  deps.out(
    `  env ${env}, api host ${apiHost ?? '(workers.dev, derived at setup)'}, owner email ${ownerEmail ?? '(none)'}, auth ${auth}, email ${mail.gmail ? 'gmail' : 'none'}${sender === undefined ? '' : `, transactional email ${sender}`}`,
  )
  if (!(await confirmProceed(deps, v.yes === true))) {
    deps.out(ABORT_LINE)
    return EXIT_DONE
  }

  // D8's order: the machine secrets file, `vibase.json`, `vibase.schema.json`, `.gitignore`, `package.json`, then the install. A write that fails removes what this run made: a leftover would refuse the rerun.
  const undo: (() => void)[] = []
  const g = generate()
  try {
    createSecretsFile(path, buildSecretsText(inputs, g))
    undo.push(() => fs.rmSync(path, { force: true }))
    createFileExclusive(
      settingsPath,
      initSettingsText(
        apiHost === null
          ? { env, workers_dev: true, auth, owner_email: ownerEmail, transactional_email }
          : { env, api_host: apiHost, auth, owner_email: ownerEmail, transactional_email },
      ),
    )
    undo.push(() => fs.rmSync(settingsPath, { force: true }))
    createFileExclusive(schemaPath, EMPTY_SCHEMA_FILE)
    undo.push(() => fs.rmSync(schemaPath, { force: true }))
    undo.push(writeFolderBasics(dir, { name: folderPackageName(dir, env), pin, pnpm: pm === 'pnpm' }))
  } catch (e) {
    undo.reverse().forEach((u) => u())
    throw e
  }

  const generated = [...(auth === 'better-auth' ? ['AUTH_SECRET'] : []), 'CREDENTIALS_KEY', 'OAUTH_STATE_SECRET']
  deps.out(`wrote ${path} (mode 600)`)
  for (const f of [settingsPath, schemaPath, join(dir, '.gitignore'), join(dir, PACKAGE_JSON), ...agentFiles])
    deps.out(`wrote ${f}`)
  deps.out(`${SETTINGS_FILE} is new: commit it`)
  deps.out(
    `generated: ${generated.join(', ')} (back it up: losing CREDENTIALS_KEY makes stored credentials unreadable)`,
  )
  const fill = [
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    ...(auth === 'clerk' ? ['CLERK_SECRET_KEY', 'CLERK_PUBLISHABLE_KEY'] : []),
  ]
  const off = [...(auth === 'better-auth' ? ['Google sign-in'] : []), ...(mail.gmail ? ['Gmail'] : [])]
  deps.out(
    `fill in: ${fill.join(', ')}${off.length > 0 ? `; ${off.join(' and ')} stay off until their Google values are added` : ''}`,
  )
  const failed = installFolder(deps, dir, pm)
  if (failed !== null) return failed
  // [[OPS501]] D7: setup reads the host, provider and owner email from `vibase.json`; only a secrets file at a non-default path is repeated.
  for (const l of nextLines(
    dir,
    `npx vibase-server setup${flag('secrets-file') ? ` --secrets-file ${shellWord(flag('secrets-file')!)}` : ''}`,
  ))
    deps.out(l)
  return EXIT_DONE
}

/** True when anything (a file, a link, a dangling link) is at the path. */
function exists(path: string): boolean {
  try {
    fs.lstatSync(path)
    return true
  } catch {
    return false
  }
}
