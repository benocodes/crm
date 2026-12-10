// The Better Auth half of verify and of the closing output, shared by both setup front-ends ([[OPS306]], [[OPS249]] D4, D5, D8). Pure but for the injected `fetch`, clock and `sleep`:
// no subprocess, no file. The expected issuer comes from the recorded PUBLIC_BASE_URL (`https://<api host>`), never from a request host ([[CORE243]] D23).

/** [[OPS249]] D5, P3 and [[OPS307]]: the statement both front-ends print on `better-auth` without email, and that the docs quote. [[CORE243]] D16's full text, owner sentence included. */
export const NO_EMAIL_STATEMENT =
  "Email is not configured: there is no self-service password reset. A member who forgets their password gets a reset link from an owner; an owner gets one from `vibase-server owner-reset` (needs this instance's Cloudflare credentials). Invitation links are printed for you to send."

/** [[DX968]] D6: what the instance folder adds under that statement. The source front-end has no `vibase.json`, so it does not print it. */
export const TURN_ON_EMAIL_LINE =
  'to send invitations and password resets by email, set transactional_email.from in vibase.json and run vibase-server redeploy (https://docs.vibase.ai/deployment/sign-in-and-email/#transactional-email)'

/** [[DX968]] D10: the same for a Deploy-button instance, which has no folder yet: the installer's closing output. The template's README says it too. */
export const buttonTurnOnEmailLine = (worker: string): string =>
  `email is off; to turn it on, attach a folder (\`npx @vibase/server-d1 init --worker ${worker}\`), set transactional_email.from in vibase.json and run \`npx vibase-server redeploy\``

export const DISCOVERY_BOUND_MS = 300_000
export const DISCOVERY_INTERVAL_MS = 10_000

/** [[GH442]] item 1: one short line per poll, so a wait of up to 300 s is visibly alive. */
export const waitLine = (elapsedMs: number): string =>
  `  waiting for the instance to come up... ${Math.round(elapsedMs / 1000)}s of ${DISCOVERY_BOUND_MS / 1000}s`

/**
 * [[GH442]] item 1: what to try when the wait ended on "did not answer". Every failure to answer is treated as transient, so a stale local DNS cache
 * (a negative entry for a just-created host) looks like a Worker that never came up. `rerun` is the front-end's own command that repeats the check.
 */
export const dnsHint = (url: string, rerun: string): string =>
  `if the host does not resolve on this machine yet (a stale local DNS cache), flush the DNS cache or open ${url}/health in a browser, then re-run ${rerun}`

/** [[GH442]] item 5: the owner invitation, held by the run and printed once, at the very end (never in a step's lines, so never before verify). */
export interface OwnerInvitation {
  email: string
  expiresAt: string
  url: string
}

/** [[GH442]] item 5: the closing "Claim your instance" block. The caller prints it last, after the final status line, through the console only. */
export function claimBlock(inv: OwnerInvitation, instanceUrl: string, ownerResetCommand: string): string[] {
  return [
    '',
    '=== Claim your instance ===',
    `Owner invitation for ${inv.email} (expires ${inv.expiresAt}; shown once, stored nowhere):`,
    `  ${inv.url}`,
    '',
    'Next:',
    `  1. open the link above in a browser and set up the owner account`,
    `  2. vibase login --server ${instanceUrl}`,
    `  3. lost the link? issue a new one with: ${ownerResetCommand}`,
  ]
}

/** [[GH442]] item 4: the sentence of the secrets step (dry run and real run) about secrets already on the Worker. */
export const secretsKeptSentence = (kept: string[]): string =>
  `${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} already on the Worker and kept as it is: a changed value in the secrets file is not applied without --rotate-secrets`

export interface DiscoveryReads {
  fetch: typeof fetch
  now(): number
  sleep(ms: number): Promise<void>
  /** A dry run reads once: a transient answer fails at once, nothing is retried. */
  dryRun: boolean
  /** [[OPS496]] D3: one read of each document, nothing retried (`vibase-server setup`; the source front-end keeps its retries). */
  once?: boolean
  /** The instant verify started, so the health wait and these reads share one bound ([[OPS308]] P2); default: now. */
  start?: number
  /** Called with one line before each wait ([[GH442]] item 1). */
  progress?: (line: string) => void
}
/** `unreachable`: the last read was "did not answer" (no response at all), the case where the DNS hint applies. */
export type IssuerCheck = { ok: true; signInMethods: string[] } | { ok: false; detail: string; unreachable?: boolean }

type Answer = { kind: 'transient'; detail: string } | { kind: 'final'; status: number; json: unknown }

/** One read: a 5xx or no answer is transient (a fresh Worker answers 500 until its secrets reach the edge, [[CORE243]] D6); anything else is final. */
async function read(f: typeof fetch, url: string): Promise<Answer> {
  try {
    const res = await f(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    if (res.status >= 500) return { kind: 'transient', detail: `answered ${res.status}` }
    let json: unknown = null
    if (res.status === 200) {
      try {
        json = await res.json()
      } catch {
        json = null
      }
    }
    return { kind: 'final', status: res.status, json }
  } catch {
    return { kind: 'transient', detail: 'did not answer' }
  }
}

/** [[OPS306]] D8, P1: the Worker serves the configured issuer, in discovery and in the RFC 8414 metadata. The retries share one bound, on the injected clock. */
export async function checkBetterAuthIssuer(base: string, r: DiscoveryReads): Promise<IssuerCheck> {
  const issuer = `${base}/auth`
  const start = r.start ?? r.now()
  let unreachable = false
  const fetchFinal = async (path: string): Promise<{ status: number; json: unknown } | string> => {
    const url = `${base}${path}`
    for (;;) {
      const a = await read(r.fetch, url)
      if (a.kind === 'final') return a
      unreachable = a.detail === 'did not answer'
      if (r.dryRun || r.once) return `${url} ${a.detail}`
      if (r.now() - start >= DISCOVERY_BOUND_MS)
        return `${url} still ${a.detail} after ${Math.round((r.now() - start) / 1000)}s in total`
      r.progress?.(waitLine(r.now() - start))
      await r.sleep(DISCOVERY_INTERVAL_MS)
    }
  }
  const disc = await fetchFinal('/.well-known/vibase')
  if (typeof disc === 'string') return { ok: false, detail: disc, unreachable }
  if (disc.status !== 200) return { ok: false, detail: `${base}/.well-known/vibase answered ${disc.status}` }
  const auth = (
    disc.json as { auth?: { provider?: unknown; issuer?: unknown; sign_in_methods?: unknown } | null } | null
  )?.auth
  if (!auth)
    return {
      ok: false,
      detail: `${base}/.well-known/vibase reports no auth provider: the Worker is not on better-auth (is AUTH_PROVIDER deployed, and the secrets in place?)`,
    }
  const bad: string[] = []
  if (auth.provider !== 'better-auth')
    bad.push(`auth.provider is ${String(auth.provider)}, setup configured better-auth`)
  if (auth.issuer !== issuer) bad.push(`auth.issuer is ${String(auth.issuer)}, setup configured ${issuer}`)
  if (bad.length) return { ok: false, detail: `${base}/.well-known/vibase disagrees: ${bad.join('; ')}` }
  const meta = await fetchFinal('/.well-known/oauth-authorization-server/auth')
  if (typeof meta === 'string') return { ok: false, detail: meta, unreachable }
  if (meta.status !== 200)
    return { ok: false, detail: `${base}/.well-known/oauth-authorization-server/auth answered ${meta.status}` }
  const metaIssuer = (meta.json as { issuer?: unknown } | null)?.issuer
  if (metaIssuer !== issuer)
    return {
      ok: false,
      detail: `${base}/.well-known/oauth-authorization-server/auth disagrees: issuer is ${String(metaIssuer)}, setup configured ${issuer}`,
    }
  const methods = Array.isArray(auth.sign_in_methods)
    ? auth.sign_in_methods.filter((m): m is string => typeof m === 'string')
    : []
  return { ok: true, signInMethods: methods }
}

/**
 * [[OPS249]] D5: email is configured when the record holds the `send_email` binding named `EMAIL` and a non-empty `AUTH_EMAIL_FROM`; one without the other is not. `block` is the env block of
 * wrangler.jsonc (`setup:remote`); `vibase-server` reads its settings file's `transactional_email` instead ([[DX968]] D6).
 */
export function emailConfigured(block: { send_email?: unknown; vars?: Record<string, unknown> } | undefined): boolean {
  const binding =
    Array.isArray(block?.send_email) &&
    block.send_email.some((b) => typeof b === 'object' && b !== null && (b as { name?: unknown }).name === 'EMAIL')
  const from = block?.vars?.AUTH_EMAIL_FROM
  return binding && typeof from === 'string' && from.trim() !== ''
}

export interface NextStepsInput {
  /** `https://<api host>`. */
  url: string
  /** The bootstrap step issued an owner invitation in this run: only then does the claim line appear. */
  claimLink: boolean
  /** Discovery's `sign_in_methods` contains `google`. */
  google: boolean
  emailConfigured: boolean
  /** With email configured: the readiness line for its sender ([[DX968]] D8), where the no-email statement would be. */
  emailLine?: string
  /** The line that follows the no-email statement, from a front-end that can say how to turn email on ([[DX968]] D6). */
  turnOnEmail?: string
  /** Today's operator-key hint lines, unchanged. */
  hint: string[]
}

/** [[OPS306]] D8: the owner's next steps on `better-auth`, in order. The invitation link itself never appears here (the closing Claim block prints it once, [[GH442]]). */
export function betterAuthNextSteps(i: NextStepsInput): string[] {
  return [
    `API: ${i.url}`,
    ...(i.claimLink ? ['the owner invitation link is printed at the very end of this output; it is shown once'] : []),
    `vibase login --server ${i.url}`,
    `MCP: ${i.url}/mcp`,
    ...(i.google ? [`manual add the redirect URI ${i.url}/auth/callback/google to the Google OAuth client`] : []),
    ...(i.emailConfigured
      ? i.emailLine
        ? [i.emailLine]
        : []
      : [NO_EMAIL_STATEMENT, ...(i.turnOnEmail ? [i.turnOnEmail] : [])]),
    ...i.hint,
  ]
}
