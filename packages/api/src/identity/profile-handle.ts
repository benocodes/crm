/** The six public profile kinds ([[CORE721]] D1). Kept apart from `IDENTITY_KINDS` until [[CORE726]] adds their rows. */
export const PROFILE_KINDS = ['linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok'] as const
export type ProfileKind = (typeof PROFILE_KINDS)[number]

export function normalizeProfileValue(_kind: ProfileKind, _value: string): string {
  throw new Error('not implemented')
}
