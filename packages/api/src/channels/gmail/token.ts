// The token resolver ([[CHN5]] D4, D68): built per page call. It opens the connection's newest credential, does the vault's one refresh POST lazily
// on the first Gmail call, keeps the access token in memory for that page only, and rotates the credential (insert the new row, delete the others,
// one batch) when Google returns a new refresh token. The credential is read and rotated through the credential store, in the control database
// ([[CORE758]] D11). Errors carry a short code only: never a token, the key or provider text.
import { sealToken, openToken } from '../../connections/credentials.js'
import type { CredentialStore } from '../../connections/credential-store.js'
import {
  GoogleRefreshError,
  refreshAccessToken,
  GOOGLE_ENDPOINTS,
  type GoogleEndpoints,
} from '../../connections/google.js'

/** A resolver failure that is not Google's verdict on the grant (that is a `GoogleRefreshError`). */
export class GmailCredentialError extends Error {
  override name = 'GmailCredentialError'
  constructor(readonly code: 'credential_key_mismatch' | 'no_credential' | 'credential_unreadable') {
    super(`Gmail credential unavailable: ${code}`)
  }
}

export interface TokenResolverDeps {
  signal?: AbortSignal
  credentials: CredentialStore
  connectionId: string
  /** The connection's owner: the principal a rotated row is attributed to ([[CHN5]] D21). */
  ownerId: string
  clientId: string
  clientSecret: string
  credentialsKey: Uint8Array
  keyVersion: number
  endpoints?: GoogleEndpoints
  fetch?: typeof fetch
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
}

export function gmailAccessToken(d: TokenResolverDeps): () => Promise<string> {
  let pending: Promise<string> | null = null
  return () => (pending ??= resolve(d))
}

async function resolve(d: TokenResolverDeps): Promise<string> {
  d.signal?.throwIfAborted()
  const credential = await d.credentials.newest(d.connectionId)
  if (!credential) throw new GmailCredentialError('no_credential')
  if (credential.keyVersion !== d.keyVersion) throw new GmailCredentialError('credential_key_mismatch')
  let refreshToken: string
  try {
    refreshToken = await openToken(d.credentialsKey, credential.sealed)
  } catch {
    throw new GmailCredentialError('credential_unreadable')
  }
  d.signal?.throwIfAborted()
  const refreshed = await refreshAccessToken({
    endpoints: d.endpoints ?? GOOGLE_ENDPOINTS,
    clientId: d.clientId,
    clientSecret: d.clientSecret,
    refreshToken,
    fetch: d.fetch ?? ((i, n) => fetch(i, n)),
    ...(d.signal ? { signal: d.signal } : {}),
  })
  d.signal?.throwIfAborted()
  if (refreshed.refreshToken !== null && refreshed.refreshToken !== refreshToken) {
    const sealed = await sealToken(d.credentialsKey, refreshed.refreshToken, d.randomBytes(12))
    await d.credentials.rotate({
      id: d.newId(),
      connectionId: d.connectionId,
      sealed,
      keyVersion: d.keyVersion,
      createdBy: d.ownerId,
      createdAt: d.clock().toISOString(),
    })
  }
  return refreshed.accessToken
}

export { GoogleRefreshError }
