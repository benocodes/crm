import { ApiError } from '../errors.js'
import { normalizeProfileValue, PROFILE_KINDS } from './profile-handle.js'

/** The one list of identity kinds every identity schema reads ([[CORE721]] D11); its values are the rows of `identity_kinds` (D16). */
export const IDENTITY_KINDS = ['email', 'phone', ...PROFILE_KINDS] as const
export type IdentityKind = (typeof IDENTITY_KINDS)[number]

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** The stored form of a phone; `identities_phone_e164` (CORE721 D6) accepts exactly what this accepts. */
export const PHONE_E164 = /^\+[1-9][0-9]{6,14}$/
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Normalises an address for storage and lookup. Throws ApiError(400, 'invalid_identity'). */
export function normalizeIdentityValue(kind: IdentityKind, value: string): string {
  if (kind === 'email') {
    const v = value.trim().toLowerCase()
    // D7: emails are lowercase ASCII on both engines; checked before the format so the refusal names the cause.
    if (/[^\u0020-\u007e]/.test(v))
      throw new ApiError(400, 'invalid_identity', 'non-ASCII email addresses are not supported')
    if (v.length > 254 || !EMAIL.test(v)) throw new ApiError(400, 'invalid_identity', 'invalid email address')
    return v
  }
  if (kind === 'phone') {
    const v = value.replace(/[\s\-.()]/g, '')
    if (!PHONE_E164.test(v)) throw new ApiError(400, 'invalid_identity', 'invalid phone number (E.164 required)')
    return v
  }
  return normalizeProfileValue(kind, value)
}

/** Normalises a company domain. Throws ApiError(400, 'validation_error'). */
export function normalizeDomain(value: string): string {
  const v = value.trim().toLowerCase()
  if (!DOMAIN.test(v)) throw new ApiError(400, 'validation_error', 'domain: invalid domain')
  return v
}
