// The two checks every install's bootstrap makes before its first marker, shared by `setup:remote` (`setup/steps.ts`), `vibase-server setup` (`instance/setup-steps.ts`) and `vibase-server button-install`
// ([[OPS783]]): one wording, one place. A mutation here turns every front-end's refusal test red.
import type { D1Like } from '@vibase/storage-d1'
import { probeBatchAtomicity } from '../../src/bootstrap-d1.js'
import type { MarkerRow } from './commands.js'

/** The link the instance must carry: the provider and the label its organisation is recorded under. */
export interface WantedLink {
  authProvider: string
  authOrgId: string
}

/**
 * [[OPS279]] D7, D9 and [[OPS65]]: why the databases cannot be bootstrapped as this deployment, or `null`. The control marker pairing is judged first (a control database paired with another
 * organisation is refused before either database is written), then the CRM marker's provider and `auth_org_id`.
 */
export function markerProblem(
  want: WantedLink,
  marker: MarkerRow | null,
  control: { organizationId: string } | null | undefined,
): string | null {
  if (control && (marker === null || control.organizationId !== marker.organizationId))
    return `the control database is already paired with organization ${control.organizationId}, not ${marker === null ? 'this deployment' : marker.organizationId}: it belongs to another deployment`
  if (marker !== null && (marker.authProvider !== want.authProvider || marker.authOrgId !== want.authOrgId))
    return `the database is marked ${marker.authProvider}:${marker.authOrgId}, not ${want.authProvider}:${want.authOrgId}: it belongs to another deployment`
  return null
}

/** The batch atomicity probe, run before the first marker is written (`marker === null`); a failure is why to stop, else `null`. */
export async function atomicityProblem(
  d1: D1Like,
  link: { organizationId: string } & WantedLink,
  marker: MarkerRow | null,
): Promise<string | null> {
  if (marker !== null) return null
  return (await probeBatchAtomicity(d1, link)) === 'not-atomic'
    ? 'atomicity probe failed (a failed batch left a row): stopping'
    : null
}
