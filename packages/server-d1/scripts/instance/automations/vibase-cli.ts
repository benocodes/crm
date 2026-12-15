// The Vibase half of an automation ([[DX992]] D2): every call is a `vibase` child process under the folder's own login, with JSON on stdout.
// A key or a webhook secret is read from that stdout and handed back to the caller; no message made here ever carries a child's stdout.
import crossSpawn from 'cross-spawn'
import { InstanceRefusal } from '../types.js'
import type { VibaseRunner } from './ports.js'

/** The real runner: the `vibase` on the PATH. */
export const spawnVibase: VibaseRunner = (args, opts) => {
  const r = crossSpawn.sync('vibase', args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
  return {
    status: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    ...(missing ? { missing } : {}),
  }
}

export const NOT_INSTALLED =
  'the vibase command is not installed: npm i -g @vibase/cli, then run `vibase login` in this folder'

/** A `vibase` call that did not succeed: `code` is the API's or the client's error code, when it gave one. */
export class VibaseFailure extends Error {
  constructor(
    readonly code: string | null,
    message: string,
  ) {
    super(message)
  }
}

/**
 * [[DX1015]] D11: the answer of a server whose OpenAPI document has no `automation_name` filter. The `vibase` CLI parses flags against that document (after one refresh of its
 * cache), so the flag is refused as usage, exit 2, with this text ([[DX1016]]'s premise test in the CLI's own suite). A missing login, a 401 and a network failure have other codes.
 */
export const lacksAutomationFilter = (e: unknown): boolean =>
  e instanceof VibaseFailure && e.code === 'usage' && e.message.includes("Unknown option '--automation-name'")

export interface Agent {
  id: string
  name: string
  scopes: string[]
  disabled_at: string | null
  /** [[DX1015]] D3: the automation the agent belongs to; `null` for any other agent. */
  automation_name: string | null
}
export interface ApiKey {
  id: string
  revoked_at: string | null
  expires_at?: string | null
}
/** [[DX1035]] D9b: a subscription's conditions as the server returns them: a field to a condition string or a list of them; `null` (or no key, on a server from before them) for none. */
export type LiveConditions = Record<string, string | string[]> | null

export interface Webhook {
  id: string
  url: string
  event_types: string[]
  status: 'active' | 'paused' | 'disabled'
  where?: LiveConditions
  becomes?: LiveConditions
}

/** The CLI prints a failure as `{ "error": { code, message } }` on stderr, possibly after notices. */
function errorOf(stderr: string): { code: string; message: string } | null {
  for (const line of stderr.split('\n').reverse()) {
    try {
      const e = (JSON.parse(line) as { error?: { code?: unknown; message?: unknown } }).error
      if (typeof e?.code === 'string') return { code: e.code, message: String(e.message ?? '') }
    } catch {
      // a notice, not the error
    }
  }
  return null
}

export function vibaseClient(run: VibaseRunner, cwd: string, env: Record<string, string>, server: string) {
  /** The profile the calls are bound to, once one is known to sign in to `server`. */
  let profile: string | null = null
  /**
   * Every call that reaches an instance names it: `--server <origin>` overrides the client's own choice (VIBASE_SERVER, the folder's `vibase.json`,
   * the default profile), and the client only uses a credential that belongs to that server, so a call can never land on another instance ([[DX995]] 995.16).
   */
  const bound = (args: string[]): string[] =>
    args[0] === 'config' ? args : [...args, '--server', server, ...(profile === null ? [] : ['--profile', profile])]
  /** The child's stdout. stderr is read only on failure: the CLI also writes notices there on success. */
  const call = (args: string[]): string => {
    const r = run(bound(args), { cwd, env })
    if (r.missing) throw new InstanceRefusal(NOT_INSTALLED)
    if (r.status === 0) return r.stdout
    const e = errorOf(r.stderr)
    throw new VibaseFailure(
      e?.code ?? null,
      `vibase ${args[0]} ${args[1]} failed: ${e ? `${e.code}: ${e.message}` : `exit ${r.status ?? 'none'}: ${r.stderr.trim().slice(-400)}`}`,
    )
  }
  const unreadable = (args: string[]) => new VibaseFailure(null, `unreadable answer from vibase ${args[0]} ${args[1]}`)
  const parse = (args: string[], text: string): any => {
    try {
      return JSON.parse(text)
    } catch {
      throw unreadable(args)
    }
  }
  /** One record, which must hold the string fields named. */
  const one = <T>(args: string[], ...fields: string[]): T => {
    const record = parse(args, call(args))
    if (fields.some((f) => typeof record?.[f] !== 'string')) throw unreadable(args)
    return record as T
  }
  /** `--all` prints one record a line. */
  const all = <T>(args: string[]): T[] => {
    const full = [...args, '--all']
    return call(full)
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => parse(full, l) as T)
  }
  /** `null` when the record is not there. */
  const orGone = <T>(fn: () => T): T | null => {
    try {
      return fn()
    } catch (e) {
      if (e instanceof VibaseFailure && e.code === 'not_found') return null
      throw e
    }
  }
  const data = (body: unknown) => ['--data', JSON.stringify(body)]

  return {
    /** From now on the calls carry `--profile <name>`: the caller has checked that it signs in to this client's server. */
    bindProfile(name: string): void {
      profile = name
    },
    /** The scopes the login holds on the instance. */
    scopes(): string[] {
      const me = one<{ active_organization?: { scopes?: unknown } | null }>(['me', 'get'])
      const scopes = me.active_organization?.scopes
      return Array.isArray(scopes) ? scopes.map(String) : []
    },
    /** The machine's default profile, `null` when it has none. */
    defaultProfile(): string | null {
      const args = ['config', 'get', 'default_profile']
      const v = parse(args, call(args))
      return typeof v === 'string' ? v : null
    },
    /** The server a profile of this machine signs in to; `null` when there is no such profile. */
    profileServer(name: string): string | null {
      const args = ['config', 'get', `profiles.${name}.server`]
      const v = parse(args, call(args))
      return typeof v === 'string' ? v : null
    },
    /** [[DX1015]] D4: the agent of an automation, found by the name it carries (0 or 1: the name is unique). */
    agentOf: (automation: string): Agent | null =>
      all<Agent>(['agents', 'list', '--automation-name', automation])[0] ?? null,
    /** [[DX1015]] D8: every agent that carries an automation name, which the deploy compares with the folder's files. */
    automationAgents: () => all<Agent>(['agents', 'list', '--automation-name', 'not.is.null']),
    createAgent: (body: { name: string; scopes: string[]; automation_name: string }) =>
      one<Agent>(['agents', 'create', ...data(body)], 'id'),
    updateAgent: (
      id: string,
      body: { name?: string; scopes?: string[]; disabled?: boolean; automation_name?: string | null },
    ) => void one<Agent>(['agents', 'update', id, ...data(body)], 'id'),
    /** [[DX1015]] D4: the agent's live keys: not revoked (the filter) and not expired (read from the record). */
    liveKeysOf: (agentId: string, now: number): ApiKey[] =>
      all<ApiKey>(['api-keys', 'list', '--agent-id', agentId, '--revoked-at', 'is.null']).filter(
        (k) => k.revoked_at === null && !(k.expires_at != null && Date.parse(k.expires_at) <= now),
      ),
    createKey: (agentId: string) =>
      one<{ id: string; key: string }>(['api-keys', 'create', ...data({ agent_id: agentId })], 'id', 'key'),
    revokeKey: (id: string) => orGone(() => one<ApiKey>(['api-keys', 'revoke', id], 'id')),
    webhooksOf: (agentId: string) => all<Webhook>(['webhooks', 'list', '--agent-id', agentId]),
    createWebhook: (body: {
      agent_id: string
      url: string
      event_types: string[]
      where?: Record<string, string[]>
      becomes?: Record<string, string[]>
    }) => one<{ id: string; secret: string }>(['webhooks', 'create', ...data(body)], 'id', 'secret'),
    /** `where` and `becomes`: the key is sent only when it differs, and `null` clears it ([[DX1035]] D9b). */
    updateWebhook: (
      id: string,
      body: {
        url?: string
        event_types?: string[]
        where?: Record<string, string[]> | null
        becomes?: Record<string, string[]> | null
      },
    ) => void one<Webhook>(['webhooks', 'update', id, ...data(body)], 'id'),
    /** `false` when it was already gone. A delete answers nothing. */
    deleteWebhook: (id: string): boolean => orGone(() => call(['webhooks', 'delete', id])) !== null,
    rotateSecret: (id: string) => one<{ secret: string }>(['webhooks', 'rotate-secret', id], 'secret').secret,
  }
}
export type VibaseClient = ReturnType<typeof vibaseClient>
