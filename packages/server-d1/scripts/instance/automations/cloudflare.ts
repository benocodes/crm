// The one Cloudflare read the automation commands add to `../cf-api.ts`: whether a Workflow exists.
import type { Credentials } from '../../setup/types.js'
import { CfApiError } from '../cf-api.js'

/** `GET accounts/{account_id}/workflows/{workflow_name}`: 404 is "no such Workflow"; 400 is one that exists with no deployed version. */
export async function workflowExists(creds: Credentials, name: string, f: typeof fetch): Promise<boolean> {
  const res = await f(
    `https://api.cloudflare.com/client/v4/accounts/${creds.accountId}/workflows/${encodeURIComponent(name)}`,
    { headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' } },
  )
  if (res.status === 404) return false
  if (res.status === 200 || res.status === 400) return true
  throw new CfApiError('Workflow', res.status)
}
