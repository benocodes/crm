// The two Cloudflare reads of the email readiness check ([[DX968]] D7), faked. The list answer is the shape of the API reference ("List sending subdomains", fetched 2026-12-10): no account of
// ours has a sending domain, so it is not a recording. The `403` body is the real one `smoked1`'s token got on that read (finding 969.2).

export const FORBIDDEN_BODY = { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }

export interface SendingSubdomain {
  name: string
  enabled: boolean
}

/** One entry as the reference documents it. */
export const sendingSubdomain = (name: string, enabled = true): SendingSubdomain & Record<string, unknown> => {
  const base = name.replace(/^\*\./, '')
  return {
    name,
    enabled,
    tag: 'aabbccdd11223344aabbccdd11223344',
    created: '2014-01-02T02:20:00Z',
    modified: '2014-01-02T02:20:00Z',
    dkim_selector: 'cf-bounce',
    return_path_domain: `cf-bounce.${base}`,
  }
}

export interface EmailApi {
  /** The zones of the account, by name. */
  zones: string[]
  /** The zone's sending subdomains, page by page. */
  pages?: SendingSubdomain[][]
  /** The zone lookup answers this status instead. */
  zoneStatus?: number
  /** The list answers this status instead. */
  listStatus?: number
  /** The read that throws (no answer at all). */
  throws?: 'zones' | 'list'
}

const CF = 'https://api.cloudflare.com/client/v4/'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const refused = (status: number) =>
  json(status, status === 403 ? FORBIDDEN_BODY : { success: false, errors: [{ code: 1000, message: 'failed' }] })

const LIST = /^zones\/([^/?]+)\/email\/sending\/subdomains(\?|$)/

/**
 * Answers the zone lookup of a name in `zones` (or of any name, with `zoneStatus` or `throws`) and the sending-subdomain list of such a zone. `undefined` for every other request, the zone
 * lookups of a name this fake does not own included when `others` is set, so a kit's own zone answer (setup's preflight) still applies.
 */
export function emailAnswer(url: string, api: EmailApi, others?: (name: string) => boolean): Response | undefined {
  if (!url.startsWith(CF)) return undefined
  const path = url.slice(CF.length)
  const u = new URL(url)
  if (path.startsWith('zones?')) {
    const name = u.searchParams.get('name') ?? ''
    if (others?.(name)) return undefined
    if (api.throws === 'zones') throw new TypeError('fetch failed')
    if (api.zoneStatus !== undefined) return refused(api.zoneStatus)
    return json(200, {
      success: true,
      errors: [],
      result: api.zones.includes(name) ? [{ id: `zone-${name}`, name }] : [],
    })
  }
  if (!LIST.test(path)) return undefined
  if (api.throws === 'list') throw new TypeError('fetch failed')
  if (api.listStatus !== undefined) return refused(api.listStatus)
  const pages = api.pages ?? [[]]
  const page = Number(u.searchParams.get('page') ?? '1')
  const result = pages[page - 1] ?? []
  return json(200, {
    success: true,
    errors: [],
    messages: [],
    result,
    result_info: {
      count: result.length,
      page,
      per_page: 20,
      total_count: pages.flat().length,
      total_pages: pages.length,
    },
  })
}

/** Whether a recorded request is on an Email Sending path ([[DX968]] D9: all of them are GETs). */
export const isEmailSendingCall = (url: string): boolean => url.startsWith(CF) && url.includes('/email/sending')
