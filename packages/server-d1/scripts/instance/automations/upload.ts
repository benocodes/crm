// The one `wrangler deploy` of the shared automations Worker ([[DX1051]] D6, [[DX1052]] D7): the built bundle (`--no-bundle`) with the digest of exactly those bytes ([[DX1015]] D7).
// `automations deploy`, `upgrade`, `redeploy`, `remove` and the install front-ends all put it with these arguments.
import { DIGEST_VAR, DIGESTS_VAR, digestsValue } from './plan.js'

export const uploadArgs = (o: {
  worker: string
  origin: string
  digest: string
  /** [[DX1059]] D8: each hosted automation's digest; no var when there is none. */
  digests: Readonly<Record<string, string>>
  configPath: string
}): string[] => [
  'deploy',
  '--no-bundle',
  '--var',
  `VIBASE_URL:${o.origin}`,
  '--var',
  `${DIGEST_VAR}:${o.digest}`,
  ...(Object.keys(o.digests).length > 0 ? ['--var', `${DIGESTS_VAR}:${digestsValue(o.digests)}`] : []),
  '--name',
  o.worker,
  '-c',
  o.configPath,
]
