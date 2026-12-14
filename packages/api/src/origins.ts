// [[API622]] D1-D3: the origin entry grammar and the one matcher. No imports on purpose: `server-d1`'s early.ts reaches this through the `@vibase/api/origins` subpath without loading the index.

/** A domain name made of letters, digits and hyphens in dot-separated labels, with an optional port. The `*.` of a wildcard entry is stripped before this runs. */
const HOST_AND_PORT = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(:[0-9]{1,5})?$/
/** `scheme://[*.]<rest>` where `rest` may end in `:*` (the whole port) or `:<digits>`. */
const WILDCARD_ENTRY = /^(https?):\/\/(\*\.)?([^*]+?)(:\*)?$/

/** An origin as a browser sends it with a wildcard's `*` already matched: one or more dot-separated host labels. */
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/

/**
 * D2: `scheme://[*.]<host>[:port]` with at least one wildcard, where `*.` is the whole first label (the base host is a domain name, no IP literal) and a trailing `:*` is the whole port (any port 1-65535; #1009). The port wildcard adds no
 * hosts, so it also takes an IPv4 literal (`http://127.0.0.1:*`) and `localhost`. Returns the base origin without the port when the port is `*`, or `undefined` for anything else (an entry with no `*` included): `*`, `https://*`, no scheme,
 * `foo*`, an inner `*`, `**`, a partial port (`80*`), `?`, a path, query or fragment, an IP-literal subdomain base, `chrome-extension://*`. Each var applies its own scheme rule to the base.
 */
export function parseWildcardOrigin(entry: string): string | undefined {
  const parts = parseParts(entry)
  if (parts === undefined) return undefined
  return `${parts.scheme}://${parts.host}${parts.port === '*' || parts.port === undefined ? '' : `:${parts.port}`}`
}

interface OriginParts {
  scheme: string
  subdomain: boolean
  host: string
  /** `'*'` for any port, a number as text, or `undefined` for none (the default port). */
  port: string | undefined
}

function parseParts(entry: string): OriginParts | undefined {
  const m = WILDCARD_ENTRY.exec(entry)
  if (m === null) return undefined
  const [, scheme, sub, rest, portStar] = m
  const subdomain = sub !== undefined
  if (!subdomain && portStar === undefined) return undefined
  const hp = HOST_AND_PORT.exec(rest)
  if (hp === null) return undefined
  const host = hp[1]
  // An IPv4 literal (all-numeric labels) is not a domain name; IPv6 never reaches here (the character class refuses `[`). The port wildcard alone adds no hosts, so it may name one.
  if (subdomain && /^[0-9.]+$/.test(host)) return undefined
  let port: string | undefined
  if (portStar !== undefined) {
    // `rest` must not carry its own port beside `:*`.
    if (hp[2] !== undefined) return undefined
    port = '*'
  } else if (hp[2] !== undefined) {
    const n = Number(hp[2].slice(1))
    if (n > 65535) return undefined
    port = hp[2].slice(1)
  }
  try {
    const base = `${scheme}://${rest}`
    if (new URL(base).origin !== base) return undefined
  } catch {
    return undefined
  }
  return { scheme, subdomain, host, port }
}

/**
 * D1/D3: does `origin` match one of `entries` (exact origins, or the wildcard form of D2)? A wildcard matches a subdomain of its host at any depth, never the bare host, another scheme or another port
 * (`:*` matches any explicit port 1-65535, never a request with no port; the same meaning as Better Auth's `trustedOrigins` matcher, proven by a parity test in `@vibase/auth`). Origins are compared as sent, case-sensitively, as `includes` did.
 */
export function originMatches(entries: readonly string[], origin: string): boolean {
  for (const entry of entries) {
    if (!entry.includes('*')) {
      if (entry === origin) return true
      continue
    }
    const parts = parseParts(entry)
    if (parts === undefined) continue
    const prefix = `${parts.scheme}://`
    if (!origin.startsWith(prefix)) continue
    let authority = origin.slice(prefix.length)
    // The port: `*` needs an explicit one in 1-65535; otherwise it must be the entry's (or both absent).
    const colon = authority.lastIndexOf(':')
    const originPort = colon === -1 ? undefined : authority.slice(colon + 1)
    if (colon !== -1) authority = authority.slice(0, colon)
    if (parts.port === '*') {
      if (originPort === undefined || !/^[0-9]{1,5}$/.test(originPort)) continue
      const n = Number(originPort)
      if (n < 1 || n > 65535) continue
    } else if (originPort !== parts.port) continue
    if (parts.subdomain) {
      const suffix = `.${parts.host}`
      if (authority.length <= suffix.length || !authority.endsWith(suffix)) continue
      if (SUBDOMAIN.test(authority.slice(0, authority.length - suffix.length))) return true
    } else if (authority === parts.host) return true
  }
  return false
}
