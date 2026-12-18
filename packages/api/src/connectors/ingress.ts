// The provider webhook route ([[CHN1070]] D18, D10's ingress half): `ANY /connectors/<provider>/*`, no Vibase authentication. The provider's `ingress(request, settings)` verifies the request and turns it into events;
// each event goes to the one connector whose claim matches, whose `handle(event, host)` runs with its bound host. A connector that throws or answers a shape nobody defined fails that request only (1070.8): the provider
// retries the whole delivery, and capture's dedupe makes the retry safe. Nothing here names the control binding: the settings port and the host factory are handed in.
import type { InstalledConnector } from '../connections/installed.js'
import type { ConnectorHostApi } from './host.js'

export interface ConnectorIngressDeps {
  connectors: readonly InstalledConnector[]
  /** The one connector of ONE provider that claims the event (the kit's `routeEvent`, handed in so this package imports nothing from the kit). */
  route: (connectors: readonly InstalledConnector[], event: Record<string, unknown>) => InstalledConnector | undefined
  /** The provider's stored settings (`{}` when none). */
  settings: (providerId: string) => Promise<Record<string, string>>
  /** A host bound to the connector, built per call. */
  hostFor: (connector: InstalledConnector) => ConnectorHostApi
  log?: (message: string, err?: unknown) => void
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const failed = (): Response =>
  json(500, { error: { code: 'connector_failed', message: 'the connector could not handle this request' } })
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nameOf = (err: unknown): string => (err instanceof Error ? err.name : 'error')

/** The provider id a `/connectors/<provider>/…` path names; null for `/connectors`, `/connectors/` and an empty segment. */
export function ingressProviderOf(pathname: string): string | null {
  const m = /^\/connectors\/([^/]+)(?:\/.*)?$/.exec(pathname)
  if (!m) return null
  try {
    return decodeURIComponent(m[1]!)
  } catch {
    return null
  }
}

export const isConnectorPath = (pathname: string): boolean =>
  pathname === '/connectors' || pathname.startsWith('/connectors/')

export async function handleConnectorIngress(
  deps: ConnectorIngressDeps,
  req: Request,
  providerId: string | null,
): Promise<Response> {
  const log =
    deps.log ?? ((message, err) => console.error(`[connectors] ${message}`, err === undefined ? '' : nameOf(err)))
  const ofProvider = providerId === null ? [] : deps.connectors.filter((c) => c.provider.id === providerId)
  const ingress = ofProvider[0]?.provider.ingress as
    | ((request: Request, settings: Record<string, string>) => unknown)
    | undefined
  if (!ingress) return json(404, { error: { code: 'not_found', message: 'no such route' } })
  const names = ofProvider.map((c) => c.id).join(', ')
  let events: Array<Record<string, unknown>>
  try {
    const result = await ingress(req, await deps.settings(providerId!))
    if (isObject(result) && 'refused' in result) {
      const r = result.refused
      if (
        isObject(r) &&
        typeof r.status === 'number' &&
        Number.isInteger(r.status) &&
        r.status >= 400 &&
        r.status <= 499 &&
        typeof r.code === 'string' &&
        r.code !== ''
      )
        return json(r.status, {
          error: { code: r.code, message: typeof r.message === 'string' ? r.message : 'the request was refused' },
        })
      log(`${providerId} ingress (connectors ${names}) refused with a shape that is not a 4xx refusal`)
      return failed()
    }
    if (!isObject(result) || !Array.isArray(result.events) || !result.events.every(isObject)) {
      log(`${providerId} ingress (connectors ${names}) answered a result that is not { events }`)
      return failed()
    }
    events = result.events as Array<Record<string, unknown>>
  } catch (err) {
    log(`${providerId} ingress (connectors ${names}) threw`, err)
    return failed()
  }
  let handled = 0
  for (const event of events) {
    const claimer = deps.route(ofProvider, event)
    if (!claimer || typeof claimer.handle !== 'function') continue
    try {
      await (claimer.handle as (event: unknown, host: unknown) => unknown)(event, deps.hostFor(claimer))
      handled++
    } catch (err) {
      log(`connector ${claimer.id} handle threw`, err)
      return failed()
    }
  }
  return json(200, handled === 0 ? { ignored: true } : { handled })
}
