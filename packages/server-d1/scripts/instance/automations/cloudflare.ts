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

const scriptRoute = (creds: Credentials, worker: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${creds.accountId}/workers/scripts/${encodeURIComponent(worker)}/subdomain`

/** [[CORE1039]]: whether the Worker's own `<worker>.<account>.workers.dev` route is on (`GET .../subdomain`). A script that does not exist (10007) has none: `false`. */
export async function workerRouteEnabled(creds: Credentials, worker: string, f: typeof fetch): Promise<boolean> {
  const res = await f(scriptRoute(creds, worker), {
    headers: { authorization: `Bearer ${creds.apiToken}`, accept: 'application/json' },
  })
  if (res.status === 404) return false
  if (res.status !== 200) throw new CfApiError('Worker workers.dev route', res.status)
  const body = (await res.json().catch(() => null)) as { result?: { enabled?: unknown } } | null
  return body?.result?.enabled === true
}

const ROUTE_ATTEMPTS = 3
const ROUTE_WAIT_MS = 2_000

/**
 * [[CORE1039]]: turns the Worker's workers.dev route on (`POST .../subdomain`, idempotent). Cloudflare answers 10007 "this Worker does not exist" for a moment after
 * the script is created, so that answer is retried, with a short wait, up to three attempts; any other failure throws at once.
 */
export async function enableWorkerRoute(
  creds: Credentials,
  worker: string,
  f: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const res = await f(scriptRoute(creds, worker), {
      method: 'POST',
      headers: { authorization: `Bearer ${creds.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    if (res.ok) return
    const notYet = res.status === 404 && JSON.stringify(await res.json().catch(() => null)).includes('10007')
    if (!notYet || attempt >= ROUTE_ATTEMPTS) throw new CfApiError('Worker workers.dev route enable', res.status)
    await sleep(ROUTE_WAIT_MS)
  }
}
