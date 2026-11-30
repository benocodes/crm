// The browser claim ([[CORE733]] D2, D3, D5, D6, D8, D9): `GET`/`POST /auth/claim`, the browser's front door to the owner invitation `bootstrap` and `owner-reset` already issue, open while the instance has
// no owner. Pre-auth, not a registry operation, composed like the invitation admission: this module is handed narrow ports and never a database ([[CORE259]] D5, `control-boundary.test.ts`). It writes nothing
// itself and nothing in the CRM database; its trace is the reissue's own audit rows. That only one owner can ever come of it is the acceptance's guarantee (D4), not the owner read here.
import { INVITATION_TTL_MS, invitationUrl, newInvitationToken, normaliseInvitationEmail } from '@vibase/api'
import type { NewInvitation } from '@vibase/storage-d1'

export const CLAIM_PATH = '/auth/claim'

export interface ClaimDeps {
  /** Whether the CRM database has a live owner membership, of any provider (D2). */
  hasOwner(): Promise<boolean>
  /** The CRM database's organisation and `system` principal, each null while it does not exist. */
  seed(): Promise<{ organizationId: string | null; systemId: string | null }>
  /** The one sanctioned writer of an owner invitation: every live owner invitation revoked and this one created, in one control batch with its audit rows. */
  reissue(a: NewInvitation & { newAuditId: () => string }): Promise<{ result: 'created' | 'live_exists' }>
  /** `PUBLIC_BASE_URL`, the invitation URL's origin; never taken from the request. */
  publicBaseUrl: string
  clock(): Date
  newId(): string
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })
const refusal = (status: number, code: string, message: string, headers?: Record<string, string>) =>
  json({ error: { code, message } }, status, headers)

/** The normalised `email` of a JSON body, or null for anything else (D6: JSON only). */
async function claimedEmail(req: Request): Promise<string | null> {
  if ((req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') return null
  const body: unknown = await req.json().catch(() => null)
  const email = (body as { email?: unknown } | null)?.email
  return typeof email === 'string' ? normaliseInvitationEmail(email) : null
}

async function claim(d: ClaimDeps, req: Request): Promise<Response> {
  const email = await claimedEmail(req)
  if (email === null) return refusal(400, 'validation_error', 'send a JSON body {"email": "<address>"}')
  if (await d.hasOwner()) return refusal(409, 'already_claimed', 'this instance already has an owner: sign in')
  const { organizationId, systemId } = await d.seed()
  if (organizationId === null || systemId === null)
    return refusal(503, 'not_initialised', 'the deployment is not initialised')
  const now = d.clock()
  const { token, hash } = await newInvitationToken((n) => crypto.getRandomValues(new Uint8Array(n)))
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS).toISOString()
  const out = await d.reissue({
    id: d.newId(),
    auditId: d.newId(),
    newAuditId: () => d.newId(),
    organizationId,
    email,
    role: 'owner',
    tokenHash: hash,
    expiresAt,
    // By the system principal: this is what makes it a first-owner invitation (D4).
    createdBy: systemId,
    // Never `email`: nothing is sent, and accepting a link proves no mailbox.
    delivery: 'link',
    now: now.toISOString(),
  })
  if (out.result === 'live_exists')
    return refusal(409, 'invitation_exists', 'a live invitation for this address already exists with another role')
  // The token leaves Vibase once, here; only its hash is stored.
  return json({ url: invitationUrl(d.publicBaseUrl, token), expires_at: expiresAt }, 201)
}

export async function handleClaim(d: ClaimDeps, req: Request): Promise<Response> {
  if (req.method === 'GET') return json({ claimable: !(await d.hasOwner()) }, 200)
  if (req.method === 'POST') return await claim(d, req)
  return refusal(405, 'method_not_allowed', 'GET and POST are the only methods', { allow: 'GET, POST' })
}
