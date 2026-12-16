// The one `wrangler deploy` of the shared automations Worker ([[DX1051]] D6, [[DX1052]] D7): the built bundle (`--no-bundle`) with the digest of exactly those bytes ([[DX1015]] D7).
// `automations deploy`, `upgrade`, `redeploy`, `remove` and the install front-ends all put it with these arguments.
import { DIGEST_VAR } from './plan.js'

export const uploadArgs = (o: { worker: string; origin: string; digest: string; configPath: string }): string[] => [
  'deploy',
  '--no-bundle',
  '--var',
  `VIBASE_URL:${o.origin}`,
  '--var',
  `${DIGEST_VAR}:${o.digest}`,
  '--name',
  o.worker,
  '-c',
  o.configPath,
]
