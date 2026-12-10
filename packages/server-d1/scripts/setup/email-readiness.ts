// Whether the transactional sender's domain can send ([[DX968]] D7, D8): two read-only Cloudflare API reads, shared by both setup front-ends and `status`. Pure but for the injected `fetch`.
// It never writes (D9: onboarding a domain writes DNS and is the domain owner's act), never sends a test mail and never throws: what it cannot read is said, not refused.
import type { Credentials } from './types.js'

export type EmailReadiness = { state: 'ready' } | { state: 'not-onboarded' } | { state: 'cannot-check'; reason: string }

export const EMAIL_OFF_LINE = 'email: off'
/** D8: `vibase.json` and the live discovery document disagree about whether email is on. */
export const EMAIL_NOT_DEPLOYED_LINE = 'email: not deployed yet (run vibase-server redeploy)'

const CF = 'https://api.cloudflare.com/client/v4/'
const PER_PAGE = 50

const domainOf = (from: string): string => from.slice(from.lastIndexOf('@') + 1)

/** Ends the check with a reason; caught by `checkEmailReadiness` alone. */
class CannotCheck extends Error {}

interface Answer {
  result: Record<string, unknown>[]
  totalPages: number
}

/** One list read. A `401` or `403` names `permission`; anything else that is not a list answer names the status, and no response at all says so. */
async function read(creds: Credentials, path: string, permission: string, f: typeof fetch): Promise<Answer> {
  let res: Response
  try {
    res = await f(`${CF}${path}`, {
      headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new CannotCheck('no answer from the Cloudflare API')
  }
  if (res.status === 401 || res.status === 403)
    throw new CannotCheck(`the token needs ${permission}: HTTP ${res.status}`)
  const body = (await res.json().catch(() => null)) as {
    success?: unknown
    result?: unknown
    result_info?: { total_pages?: unknown } | null
  } | null
  if (res.status !== 200 || body?.success === false || !Array.isArray(body?.result))
    throw new CannotCheck(`the Cloudflare API answered HTTP ${res.status}`)
  const pages = body.result_info?.total_pages
  return { result: body.result as Record<string, unknown>[], totalPages: typeof pages === 'number' ? pages : 1 }
}

/** The zone `domain` is on, found by walking up its labels as setup's preflight does; `null`: none is visible. */
async function findZone(
  creds: Credentials,
  domain: string,
  f: typeof fetch,
): Promise<{ id: string; name: string } | null> {
  const labels = domain.split('.')
  for (let i = 0; i <= labels.length - 2; i++) {
    const name = labels.slice(i).join('.')
    const { result } = await read(
      creds,
      `zones?name=${encodeURIComponent(name)}`,
      `Zone / Zone / Read on ${domain}'s zone`,
      f,
    )
    const zone = result.find((z) => z.name === name && typeof z.id === 'string')
    if (zone) return { id: zone.id as string, name }
  }
  return null
}

/** A sending-subdomain name covers `domain` when it is the domain, or `*.base` with the domain strictly under `base`, at any depth (never `base` itself). */
const covers = (name: string, domain: string): boolean =>
  name === domain || (name.startsWith('*.') && domain.endsWith(name.slice(1)))

export async function checkEmailReadiness(creds: Credentials, from: string, f: typeof fetch): Promise<EmailReadiness> {
  const domain = domainOf(from).toLowerCase()
  try {
    const zone = await findZone(creds, domain, f)
    if (zone === null) return { state: 'not-onboarded' }
    for (let page = 1, last = 1; page <= last; page++) {
      const a = await read(
        creds,
        `zones/${zone.id}/email/sending/subdomains?page=${page}&per_page=${PER_PAGE}`,
        `Zone / Email Sending / Read on the zone ${zone.name}`,
        f,
      )
      if (
        a.result.some((s) => s.enabled === true && typeof s.name === 'string' && covers(s.name.toLowerCase(), domain))
      )
        return { state: 'ready' }
      last = a.totalPages
    }
    return { state: 'not-onboarded' }
  } catch (e) {
    if (e instanceof CannotCheck) return { state: 'cannot-check', reason: e.message }
    throw e
  }
}

/** D8's hint under "not onboarded". */
const onboardHint = (d: string): string =>
  `onboard ${d} in Cloudflare (Compute > Email Service > Email Sending > Onboard Domain, or \`npx wrangler email sending enable ${d}\`); it adds DNS records on cf-bounce.${d}, and a DMARC p=reject record if ${d} has none. Sending to any address needs Workers Paid.`

/** The one email line `setup` and `status` print for a configured sender. */
export function emailLine(from: string, r: EmailReadiness): string {
  if (r.state === 'ready') return `email: ${from}: ready`
  if (r.state === 'not-onboarded') return `email: ${from}: not onboarded; ${onboardHint(domainOf(from).toLowerCase())}`
  return `email: ${from}: cannot check (${r.reason})`
}
