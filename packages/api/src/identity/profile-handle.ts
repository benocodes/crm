import { ApiError } from '../errors.js'

// [[CORE721]] D2-D4: turns a public profile URL or handle into the stored lowercase handle. Pure, with no network call.
// Operations reach it through `normalizeIdentityValue`.

/** The six public profile kinds ([[CORE721]] D1), part of `IDENTITY_KINDS`. */
export const PROFILE_KINDS = ['linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok'] as const
export type ProfileKind = (typeof PROFILE_KINDS)[number]
export const isProfileKind = (kind: string): boolean => (PROFILE_KINDS as readonly string[]).includes(kind)

type Platform = {
  readonly label: string
  /** The host the wrong-platform refusal names. */
  readonly domain: string
  readonly hosts: RegExp
  /** The first path segments, lowercase, that are platform pages and not a person; refused as bare handles too, except LinkedIn's. */
  readonly reserved: ReadonlySet<string>
  /** The handle's shape after lowercasing. */
  readonly shape: RegExp
}

const PLATFORMS: Readonly<Record<ProfileKind, Platform>> = {
  linkedin: {
    label: 'LinkedIn',
    domain: 'linkedin.com',
    // [a-z]{2}: the country subdomains (uk., de.)
    hosts: /^(?:(?:www|m|[a-z]{2})\.)?linkedin\.com$/,
    reserved: new Set(['company', 'school', 'showcase', 'groups', 'pub', 'posts', 'feed']),
    // Letters in any script, with their combining marks (never first), decimal digits, `-` and `_`; counted in code points.
    shape: /^(?!\p{M})[\p{L}\p{M}\p{Nd}_-]{3,100}$/u,
  },
  x: {
    label: 'X',
    domain: 'x.com',
    hosts: /^(?:(?:www|m|mobile)\.)?(?:x|twitter)\.com$/,
    reserved: new Set(
      'i home explore search hashtag intent share settings messages notifications compose login signup tos privacy'.split(
        ' ',
      ),
    ),
    shape: /^[a-z0-9_]{1,15}$/,
  },
  github: {
    label: 'GitHub',
    domain: 'github.com',
    hosts: /^(?:(?:www|m)\.)?github\.com$/,
    reserved: new Set(
      'orgs settings about features pricing explore topics marketplace sponsors login join enterprise collections trending notifications apps search new pulls issues'.split(
        ' ',
      ),
    ),
    // no leading or trailing `-`, no `--`
    shape: /^(?=.{1,39}$)[a-z0-9]+(?:-[a-z0-9]+)*$/,
  },
  instagram: {
    label: 'Instagram',
    domain: 'instagram.com',
    hosts: /^(?:(?:www|m)\.)?instagram\.com$/,
    reserved: new Set('p reel reels explore stories accounts direct tv about developer legal web'.split(' ')),
    // no leading or trailing `.`, no `..`
    shape: /^(?=.{1,30}$)[a-z0-9_]+(?:\.[a-z0-9_]+)*$/,
  },
  facebook: {
    label: 'Facebook',
    domain: 'facebook.com',
    hosts: /^(?:(?:www|m|mbasic|web)\.)?(?:facebook|fb)\.com$/,
    // any other `*.php` first segment is refused too (below)
    reserved: new Set(
      'pages groups events watch marketplace gaming hashtag reel stories photo.php story.php permalink.php sharer share login home.php messages notifications settings friends help policies privacy'.split(
        ' ',
      ),
    ),
    // a numeric id of 1-20 digits, or a username of 5-50 with a letter, periods kept (D4). Facebook's own rules (726.2): a username neither starts
    // nor ends with `.` (the first lookahead), and holds no dot-separated label `com` or `net`, so it cannot end like a web address (the second).
    shape: /^(?:[0-9]{1,20}|(?!\.|.*\.$)(?!(?:.*\.)?(?:com|net)(?:\.|$))(?=[0-9.]*[a-z])[a-z0-9.]{5,50})$/,
  },
  tiktok: {
    label: 'TikTok',
    domain: 'tiktok.com',
    hosts: /^(?:(?:www|m)\.)?tiktok\.com$/,
    reserved: new Set(),
    // 2-24, not ending in `.` (TikTok's own rule)
    shape: /^[a-z0-9._]{1,23}[a-z0-9_]$/,
  },
}

/** Hosts whose links only redirect: following one needs a network call. TikTok's `/t/` links are matched by path. */
const SHORT_HOSTS =
  /^(?:www\.)?(?:vm\.tiktok\.com|vt\.tiktok\.com|fb\.me|fb\.watch|lnkd\.in|t\.co|instagr\.am|git\.io)$/

/** Scheme (optional), authority, path, query; the fragment is dropped. Split by hand so Node and workerd cannot differ. */
const URL_PARTS = /^(?:https?:\/\/)?([^/?#]*)([^?#]*)(?:\?([^#]*))?/i

/** A host as matched: lowercase, without the one trailing dot of the DNS root form (`github.com.`). */
const asHost = (host: string) => host.toLowerCase().replace(/\.$/, '')

/** `segment` (lowercase) names a platform page: a reserved word, or any `*.php` on Facebook. */
const isPlatformPage = (kind: ProfileKind, segment: string) =>
  PLATFORMS[kind].reserved.has(segment) || (kind === 'facebook' && segment.endsWith('.php'))

const platformPage = (kind: ProfileKind) => invalid(`not a person's profile: a ${PLATFORMS[kind].label} platform page`)

const invalid = (message: string) => new ApiError(400, 'invalid_identity', message)
const shortLink = () => invalid('short link: short links are not followed, give the profile URL or the handle')

/** The handle part of a profile URL, still as written. Refuses everything but a profile path. */
function handleInUrl(kind: ProfileKind, url: string): string {
  const platform = PLATFORMS[kind]
  const [, authority = '', path = '', query = ''] = URL_PARTS.exec(url)!
  const host = asHost(authority)
  const notProfile = () => invalid(`not a profile URL (${platform.label})`)
  if (SHORT_HOSTS.test(host) || (PLATFORMS.tiktok.hosts.test(host) && /^\/t(\/|$)/i.test(path))) throw shortLink()
  // a port, userinfo or another scheme (`ftp:`) is not a profile link
  if (host === '' || /[:@]/.test(host)) throw notProfile()
  if (!platform.hosts.test(host))
    throw invalid(`wrong platform: expected a profile URL on ${platform.domain} (${platform.label})`)
  // one optional trailing slash
  const segments = path.replace(/\/$/, '').split('/').slice(1)
  const [first = '', second, third] = segments
  const head = first.toLowerCase()
  // `profile.php?id=` is the one Facebook `*.php` page that names a person
  if (isPlatformPage(kind, head) && !(kind === 'facebook' && head === 'profile.php')) throw platformPage(kind)
  if (kind === 'linkedin') {
    if (segments.length !== 2 || head !== 'in' || !second) throw notProfile()
    return second
  }
  if (kind === 'facebook' && (head === 'people' || head === 'profile.php')) {
    let id: string | null | undefined
    if (head === 'people' && segments.length === 3 && second) id = third
    if (head === 'profile.php' && segments.length === 1) id = new URLSearchParams(query).get('id')
    if (id === null || id === undefined) throw notProfile()
    // these two forms name a numeric id, never a username
    if (!/^[0-9]+$/.test(id)) throw invalid(`invalid ${platform.label} handle`)
    return id
  }
  if (segments.length !== 1 || !first) throw notProfile()
  if (kind === 'tiktok') {
    if (!first.startsWith('@')) throw notProfile()
    return first.slice(1)
  }
  return first
}

function percentDecoded(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value // malformed: the `%` fails the shape
  }
}

/** Normalises a public profile URL or handle for storage and lookup. Throws ApiError(400, 'invalid_identity'). */
export function normalizeProfileValue(kind: ProfileKind, value: string): string {
  const platform = PLATFORMS[kind]
  const input = value.trim().replace(/^@/, '')
  const isUrl =
    /^https?:\/\//i.test(input) || input.includes('/') || platform.hosts.test(asHost(input.split(/[?#]/)[0]!))
  let handle = isUrl ? handleInUrl(kind, input) : input
  if (kind === 'linkedin') handle = percentDecoded(handle)
  handle = handle.toLowerCase()
  // one stored form for canonically equal spellings (a composed and a decomposed `ü`)
  if (kind === 'linkedin') handle = handle.normalize('NFC')
  // A stored value reads back as `<host>/<value>`, so a platform page is no handle, bare or not. LinkedIn's slugs sit after `/in/`.
  if (kind !== 'linkedin' && isPlatformPage(kind, handle)) throw platformPage(kind)
  // A stored value is normalised again (the doors, D14), so a handle that would then read as a URL is refused.
  if (!platform.shape.test(handle) || platform.hosts.test(asHost(handle)))
    throw invalid(`invalid ${platform.label} handle`)
  return handle
}
