import { describe, expect, it } from 'vitest'
import { ApiError } from '../errors.js'
import { normalizeProfileValue, PROFILE_KINDS, type ProfileKind } from './profile-handle.js'

// [[CORE721]] D2-D4: a profile URL or handle becomes the stored lowercase handle, with no network call.

/** The refusal classes of D2; each message matches exactly one pattern (checked below). */
const CLASSES = {
  platform: /^wrong platform: expected a profile URL on \S+ \((LinkedIn|X|GitHub|Instagram|Facebook|TikTok)\)/,
  url: /^not a profile URL \((LinkedIn|X|GitHub|Instagram|Facebook|TikTok)\)/,
  person: /^not a person's profile/,
  short: /^short link/,
  handle: /^invalid (LinkedIn|X|GitHub|Instagram|Facebook|TikTok) handle/,
} as const
type Refusal = keyof typeof CLASSES

const NAMES: Record<ProfileKind, string> = {
  linkedin: 'LinkedIn',
  x: 'X',
  github: 'GitHub',
  instagram: 'Instagram',
  facebook: 'Facebook',
  tiktok: 'TikTok',
}

type Accepted = readonly [input: string, handle: string]
type Refused = readonly [input: string, refusal: Refusal]

const ACCEPTED: Record<ProfileKind, readonly Accepted[]> = {
  linkedin: [
    ['ori-ben', 'ori-ben'],
    ['@ori-ben', 'ori-ben'],
    ['  Ori-Ben  ', 'ori-ben'],
    ['ori_ben99', 'ori_ben99'],
    ['https://www.linkedin.com/in/ori-ben', 'ori-ben'],
    ['https://www.linkedin.com/in/Ori-Ben/', 'ori-ben'],
    ['http://linkedin.com/in/ori-ben', 'ori-ben'],
    ['linkedin.com/in/ori-ben', 'ori-ben'],
    ['LinkedIn.COM/IN/Ori-Ben', 'ori-ben'],
    ['HTTPS://WWW.LINKEDIN.COM/in/ori-ben', 'ori-ben'],
    ['m.linkedin.com/in/ori-ben', 'ori-ben'],
    ['https://uk.linkedin.com/in/ori-ben', 'ori-ben'],
    ['de.linkedin.com/in/ori-ben/', 'ori-ben'],
    ['https://www.linkedin.com/in/ori-ben?utm_source=share&utm_medium=member', 'ori-ben'],
    ['https://www.linkedin.com/in/ori-ben/#about', 'ori-ben'],
    ['https://www.linkedin.com/in/ori-ben?x=a/b', 'ori-ben'],
    ['https://www.linkedin.com/in/j%C3%BCrgen-m%C3%BCller', 'jürgen-müller'],
    ['https://www.linkedin.com/in/J%C3%9Crgen', 'jürgen'],
    ['j%C3%BCrgen', 'jürgen'],
    ['Jürgen-Müller', 'jürgen-müller'],
    // decomposed input (u + U+0308) is stored composed
    ['jürgen', 'jürgen'],
    ['https://www.linkedin.com/in/%D0%98%D0%B2%D0%B0%D0%BD', 'иван'],
    ['山田太郎', '山田太郎'],
    // a Devanagari vowel sign is a combining mark, part of the script's words
    ['रवि-कुमार', 'रवि-कुमार'],
    ['https://www.linkedin.com/in/company', 'company'],
    // LinkedIn's reserved words sit where `in` sits, not where the slug does
    ['company', 'company'],
  ],
  x: [
    ['ori', 'ori'],
    ['@Ori_Ben', 'ori_ben'],
    ['https://x.com/Ori', 'ori'],
    ['x.com/ori/', 'ori'],
    ['X.com/ORI', 'ori'],
    ['www.x.com/ori', 'ori'],
    ['m.x.com/ori', 'ori'],
    ['https://twitter.com/ori', 'ori'],
    ['twitter.com/ori', 'ori'],
    ['https://www.twitter.com/ori', 'ori'],
    ['https://mobile.twitter.com/ori', 'ori'],
    ['mobile.x.com/ori', 'ori'],
    ['https://m.twitter.com/ori', 'ori'],
    ['https://x.com/ori?s=20&t=abc', 'ori'],
    ['https://x.com/ori#top', 'ori'],
    ['@x.com/ori', 'ori'],
  ],
  github: [
    ['octocat', 'octocat'],
    ['@OctoCat', 'octocat'],
    ['https://github.com/OctoCat', 'octocat'],
    ['github.com/octocat/', 'octocat'],
    ['www.github.com/octocat', 'octocat'],
    ['m.github.com/octocat', 'octocat'],
    ['GitHub.com/octocat', 'octocat'],
    ['https://github.com/octocat?tab=repositories', 'octocat'],
    ['https://github.com/octocat#readme', 'octocat'],
    ['http://github.com./octocat', 'octocat'],
  ],
  instagram: [
    ['nasa', 'nasa'],
    ['@Na.Sa_1', 'na.sa_1'],
    ['https://www.instagram.com/NASA/', 'nasa'],
    ['instagram.com/nasa', 'nasa'],
    ['m.instagram.com/nasa', 'nasa'],
    ['http://Instagram.com/nasa', 'nasa'],
    ['https://www.instagram.com/nasa/?hl=en', 'nasa'],
    ['https://www.instagram.com/nasa#x', 'nasa'],
    // a dotted handle that only begins like a host is a handle
    ['instagram.community', 'instagram.community'],
  ],
  facebook: [
    ['john.smith', 'john.smith'],
    ['@John.Smith', 'john.smith'],
    ['https://www.facebook.com/John.Smith', 'john.smith'],
    ['facebook.com/john.smith/', 'john.smith'],
    ['m.facebook.com/john.smith', 'john.smith'],
    ['https://fb.com/john.smith', 'john.smith'],
    ['www.fb.com/john.smith', 'john.smith'],
    ['https://mbasic.facebook.com/john.smith', 'john.smith'],
    ['https://web.facebook.com/john.smith', 'john.smith'],
    ['FaceBook.com/john.smith', 'john.smith'],
    ['https://www.facebook.com/john.smith?ref=bookmarks', 'john.smith'],
    ['https://www.facebook.com/john.smith#intro', 'john.smith'],
    ['https://www.facebook.com/profile.php?id=100004123456789', '100004123456789'],
    ['facebook.com/profile.php?ref=x&id=100004123456789&sk=about', '100004123456789'],
    ['https://www.facebook.com/Profile.php?id=100004123456789#a', '100004123456789'],
    ['https://www.facebook.com/people/John-Smith/100004123456789', '100004123456789'],
    ['https://www.facebook.com/people/J%C3%BCrgen/100004123456789/', '100004123456789'],
    ['https://www.facebook.com/100004123456789', '100004123456789'],
    ['100004123456789', '100004123456789'],
    ['@100004123456789', '100004123456789'],
    // a host with one trailing dot is that host
    ['https://www.facebook.com./john.smith', 'john.smith'],
  ],
  tiktok: [
    ['khaby.lame', 'khaby.lame'],
    ['@Khaby.Lame', 'khaby.lame'],
    ['https://www.tiktok.com/@Khaby.Lame', 'khaby.lame'],
    ['tiktok.com/@khaby_1/', 'khaby_1'],
    ['m.tiktok.com/@khaby', 'khaby'],
    ['TikTok.com/@khaby', 'khaby'],
    ['https://www.tiktok.com/@khaby?lang=en', 'khaby'],
    ['https://www.tiktok.com/@khaby#x', 'khaby'],
  ],
}

const each = (inputs: readonly string[], refusal: Refusal): Refused[] => inputs.map((i) => [i, refusal])

const SHORT_LINKS = [
  'https://vm.tiktok.com/ZMabc123/',
  'vt.tiktok.com/ZSabc/',
  'https://www.tiktok.com/t/ZTabc123/',
  'https://fb.me/abc',
  'https://fb.watch/abc/',
  'https://lnkd.in/abc',
  'lnkd.in/abc',
  'https://t.co/abc',
  'https://instagr.am/p/abc',
  'https://git.io/abc',
]

const REFUSED: Record<ProfileKind, readonly Refused[]> = {
  linkedin: [
    ...each(
      ['company', 'school', 'showcase', 'groups', 'pub', 'posts', 'feed'].map(
        (s) => `https://www.linkedin.com/${s}/acme`,
      ),
      'person',
    ),
    ['linkedin.com/Company/acme', 'person'],
    ['linkedin.com/feed', 'person'],
    ...each(
      [
        'https://www.linkedin.com/in/ori-ben/details/experience',
        'https://www.linkedin.com/in/ori-ben//',
        'https://www.linkedin.com/in/',
        'https://www.linkedin.com/in',
        'https://www.linkedin.com/ori-ben',
        'https://www.linkedin.com/',
        'https://www.linkedin.com',
        'linkedin.com',
        'linkedin.com?x=1',
        'https://user@linkedin.com/in/ori-ben',
        'https://linkedin.com:443/in/ori-ben',
        'ftp://linkedin.com/in/ori-ben',
      ],
      'url',
    ),
    ...each(
      [
        'https://github.com/ori-ben',
        'github.com/ori-ben',
        'https://usa.linkedin.com/in/ori-ben',
        'https://blog.linkedin.com/in/ori-ben',
        'https://uk.www.linkedin.com/in/ori-ben',
        'https://linkedin.com.evil.example/in/ori-ben',
        'https://evillinkedin.com/in/ori-ben',
        'in/ori-ben',
      ],
      'platform',
    ),
    ...each(
      ['ori ben', 'ori.ben', 'ori%2Fben', 'ori%zz', '', '   ', '@', '@@ori-ben', 'linkedin.com/in/ori%20ben'],
      'handle',
    ),
    ...each(SHORT_LINKS, 'short'),
  ],
  x: [
    ...each(
      [
        'i',
        'home',
        'explore',
        'search',
        'hashtag',
        'intent',
        'share',
        'settings',
        'messages',
        'notifications',
        'compose',
        'login',
        'signup',
        'tos',
        'privacy',
      ].map((s) => `https://x.com/${s}`),
      'person',
    ),
    ['https://twitter.com/intent/follow?screen_name=ori', 'person'],
    ['https://x.com/Home', 'person'],
    ['Home', 'person'],
    ...each(
      ['https://x.com/ori/status/1234567890', 'x.com/ori/likes', 'https://x.com/', 'x.com', 'twitter.com'],
      'url',
    ),
    ...each(['https://www.instagram.com/ori', 'https://api.x.com/ori', 'fakex.com/ori'], 'platform'),
    ...each(['ori-ben', 'ori.ben', 'o ri', 'https://x.com/ori%20', 'https://x.com/@ori'], 'handle'),
    ...each(SHORT_LINKS, 'short'),
  ],
  github: [
    ...each(
      [
        'orgs',
        'settings',
        'about',
        'features',
        'pricing',
        'explore',
        'topics',
        'marketplace',
        'sponsors',
        'login',
        'join',
        'enterprise',
        'collections',
        'trending',
        'notifications',
        'apps',
        'search',
        'new',
        'pulls',
        'issues',
      ].map((s) => `https://github.com/${s}`),
      'person',
    ),
    ['github.com/orgs/acme/people', 'person'],
    ['orgs', 'person'],
    ...each(['https://github.com/octocat/hello-world', 'github.com', 'https://github.com/'], 'url'),
    ...each(
      ['https://gitlab.com/octocat', 'https://gist.github.com/octocat', 'linkedin.com/in/octocat', 'octocat/hello'],
      'platform',
    ),
    ...each(['octo_cat', 'octo.cat'], 'handle'),
    ...each(SHORT_LINKS, 'short'),
  ],
  instagram: [
    ...each(
      [
        'p',
        'reel',
        'reels',
        'explore',
        'stories',
        'accounts',
        'direct',
        'tv',
        'about',
        'developer',
        'legal',
        'web',
      ].map((s) => `https://www.instagram.com/${s}/`),
      'person',
    ),
    ['https://www.instagram.com/p/Cabc123/', 'person'],
    ['explore', 'person'],
    ...each(['https://www.instagram.com/nasa/tagged/', 'instagram.com', 'https://instagram.com/'], 'url'),
    ...each(['https://www.tiktok.com/@nasa', 'https://help.instagram.com/nasa'], 'platform'),
    // a handle equal to one of the kind's hosts would read back as a URL, so it is never stored
    ...each(['na-sa', 'https://www.instagram.com/instagram.com', 'instagram.com/www.instagram.com'], 'handle'),
    ...each(SHORT_LINKS, 'short'),
  ],
  facebook: [
    ...each(
      [
        'pages',
        'groups',
        'events',
        'watch',
        'marketplace',
        'gaming',
        'hashtag',
        'reel',
        'stories',
        'photo.php',
        'story.php',
        'permalink.php',
        'sharer',
        'share',
        'login',
        'home.php',
        'messages',
        'notifications',
        'settings',
        'friends',
        'help',
        'policies',
        'privacy',
        'sharer.php',
        'video.php',
      ].map((s) => `https://www.facebook.com/${s}`),
      'person',
    ),
    ['https://www.facebook.com/pages/Acme/123456', 'person'],
    ['https://www.facebook.com/photo.php?fbid=1', 'person'],
    ['marketplace', 'person'],
    ['profile.php', 'person'],
    ...each(
      [
        'https://www.facebook.com/john.smith/about',
        'https://www.facebook.com/100004123456789/posts/1',
        'https://www.facebook.com/people/John-Smith',
        'https://www.facebook.com/people',
        'https://www.facebook.com/people//100004123456789',
        'https://www.facebook.com/people/John-Smith/100004123456789/about',
        'https://www.facebook.com/profile.php',
        'https://www.facebook.com/profile.php?ref=1',
        'https://www.facebook.com/profile.php/x?id=1',
        'https://www.facebook.com/',
        'facebook.com',
        'fb.com',
      ],
      'url',
    ),
    ...each(['https://www.instagram.com/john.smith', 'https://business.facebook.com/john.smith'], 'platform'),
    ['facebook.com.', 'url'],
    ['https://fb.me./abc', 'short'],
    ['facebook.com/facebook.com.', 'handle'],
    ['https://www.facebook.com../john.smith', 'platform'],
    ...each(
      [
        'https://www.facebook.com/profile.php?id=john.smith',
        'https://www.facebook.com/profile.php?id=',
        'https://www.facebook.com/people/John-Smith/john',
        'john_smith',
        'facebook.com/mbasic.facebook.com',
      ],
      'handle',
    ),
    ...each(SHORT_LINKS, 'short'),
  ],
  tiktok: [
    ...each(
      [
        'https://www.tiktok.com/khaby',
        'https://www.tiktok.com/tag/dance',
        'https://www.tiktok.com/%40khaby',
        'https://www.tiktok.com/@khaby/video/7123456789',
        'https://www.tiktok.com/@khaby/live',
        'https://www.tiktok.com/',
        'tiktok.com',
      ],
      'url',
    ),
    ...each(['https://www.instagram.com/khaby', 'https://ads.tiktok.com/@khaby'], 'platform'),
    ['tiktok.com.', 'url'],
    ['https://www.tiktok.com./t/ZTabc123/', 'short'],
    ...each(
      ['kha-by', 'https://www.tiktok.com/@@khaby', 'https://www.tiktok.com/@', 'tiktok.com/@m.tiktok.com'],
      'handle',
    ),
    ...each(SHORT_LINKS, 'short'),
  ],
}

const a = (n: number) => 'a'.repeat(n)

/** Group 2: each shape at its edges, as bare input. A refusal here is always `handle`. */
const BOUNDARIES: Record<ProfileKind, { accepted: readonly Accepted[]; refused: readonly string[] }> = {
  linkedin: {
    accepted: [
      ['abc', 'abc'],
      [a(100), a(100)],
      // 100 code points, 200 UTF-16 units
      ['𠀀'.repeat(100), '𠀀'.repeat(100)],
      ['-ab-', '-ab-'],
      ['a--b', 'a--b'],
      ['_ab_', '_ab_'],
    ],
    refused: ['ab', a(101), '𠀀'.repeat(101), '𠀀𠀀', '́ab', 'ab!', 'ab€', 'a b'],
  },
  x: {
    accepted: [
      ['a', 'a'],
      [a(15), a(15)],
      ['_a_', '_a_'],
      ['a__b', 'a__b'],
    ],
    refused: ['', a(16), 'é'],
  },
  github: {
    accepted: [
      ['a', 'a'],
      [a(39), a(39)],
      ['a-b-c', 'a-b-c'],
      ['123', '123'],
    ],
    refused: ['', a(40), '-ab', 'ab-', 'a--b', '-'],
  },
  instagram: {
    accepted: [
      ['a', 'a'],
      [a(30), a(30)],
      ['a.b.c', 'a.b.c'],
      ['_a_', '_a_'],
      ['a__b', 'a__b'],
    ],
    refused: ['', a(31), '.ab', 'ab.', 'a..b', '.'],
  },
  facebook: {
    accepted: [
      ['abcde', 'abcde'],
      [a(50), a(50)],
      ['1234a', '1234a'],
      // all digits is an id, 1 to 20 of them, never a username
      ['1', '1'],
      ['12345', '12345'],
      ['9'.repeat(20), '9'.repeat(20)],
      ['facebook.com/7', '7'],
    ],
    refused: [
      'abcd',
      a(51),
      '9'.repeat(21),
      'facebook.com/' + '9'.repeat(21),
      'facebook.com/profile.php?id=' + '9'.repeat(21),
      // no letter and not all digits
      '12.345',
      '12345.',
      'abc_de',
      '',
    ],
  },
  tiktok: {
    accepted: [
      ['ab', 'ab'],
      [a(24), a(24)],
      ['_.a', '_.a'],
    ],
    // not ending in `.`
    refused: ['a', a(25), '', '..', 'a.'],
  },
}

function refusalOf(kind: ProfileKind, input: string): ApiError {
  let result: string
  try {
    result = normalizeProfileValue(kind, input)
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError)
    return e as ApiError
  }
  throw new Error(`${kind} ${JSON.stringify(input)} was accepted as ${JSON.stringify(result)}`)
}

/** Status, code and the one D2 class the message belongs to. */
function expectRefusal(kind: ProfileKind, input: string, refusal: Refusal): void {
  const e = refusalOf(kind, input)
  expect([e.status, e.code]).toEqual([400, 'invalid_identity'])
  const matched = (Object.keys(CLASSES) as Refusal[]).filter((c) => CLASSES[c].test(e.message))
  expect(matched, e.message).toEqual([refusal])
  // The wrong platform names the platform expected, an invalid handle or URL the platform asked for. A short link may name any.
  if (refusal !== 'short' && refusal !== 'person') expect(CLASSES[refusal].exec(e.message)?.[1]).toBe(NAMES[kind])
}

const accepted = PROFILE_KINDS.flatMap((kind) =>
  [...ACCEPTED[kind], ...BOUNDARIES[kind].accepted].map(([input, handle]) => ({ kind, input, handle })),
)

describe('PROFILE_KINDS', () => {
  it('is the six platform names of D1', () => {
    expect([...PROFILE_KINDS]).toEqual(['linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok'])
  })
})

describe.each(PROFILE_KINDS)('%s: URL shapes', (kind) => {
  it.each(ACCEPTED[kind])('accepts %j as %j', (input, handle) => {
    expect(normalizeProfileValue(kind, input)).toBe(handle)
  })
  it.each(REFUSED[kind])('refuses %j (%s)', (input, refusal) => {
    expectRefusal(kind, input, refusal)
  })
})

describe.each(PROFILE_KINDS)('%s: shape boundaries', (kind) => {
  it.each(BOUNDARIES[kind].accepted)('accepts %j', (input, handle) => {
    expect(normalizeProfileValue(kind, input)).toBe(handle)
  })
  it.each(BOUNDARIES[kind].refused)('refuses %j', (input) => {
    expectRefusal(kind, input, 'handle')
  })
})

// [[CORE726]] (726.2, D2 amended): a Facebook username neither starts nor ends with `.` nor holds a dot-separated label `com` or `net`.
const FACEBOOK_FORMS: ReadonlyArray<readonly [string, (name: string) => string]> = [
  ['bare', (n) => n],
  ['with @', (n) => `@${n}`],
  ['facebook.com path', (n) => `https://www.facebook.com/${n}`],
  ['facebook.com path, no scheme', (n) => `facebook.com/${n}/`],
  ['fb.com path', (n) => `https://fb.com/${n}`],
  ['trailing-dot host path', (n) => `facebook.com./${n}`],
]
const facebookRows = (names: readonly string[]) =>
  names.flatMap((name) => FACEBOOK_FORMS.map(([form, of]) => [name, form, of(name)] as const))

describe('facebook amendment (726.2): no period at either end', () => {
  it.each(facebookRows(['.john.', 'john.', '.john', '.john.smith', 'john.smith.']))(
    'refuses %j (%s) as an invalid handle',
    (_name, _form, input) => {
      expectRefusal('facebook', input, 'handle')
    },
  )
})

describe('facebook amendment (726.2): no label com or net', () => {
  it.each(facebookRows(['facebook.com.evil', 'john.com', 'a.net.b', 'com.john', 'John.NET']))(
    'refuses %j (%s) as an invalid handle',
    (_name, _form, input) => {
      expectRefusal('facebook', input, 'handle')
    },
  )
})

describe('facebook amendment (726.2): still accepted, and idempotent', () => {
  it.each(facebookRows(['john.smith', 'john.comstock', 'john.network', 'dotcom.john', 'telecom']))(
    'accepts %j (%s)',
    (name, _form, input) => {
      expect(normalizeProfileValue('facebook', input)).toBe(name)
      expect(normalizeProfileValue('facebook', name)).toBe(name)
    },
  )
  it.each(facebookRows(['100004123456789']))('accepts the numeric id %j (%s)', (name, _form, input) => {
    expect(normalizeProfileValue('facebook', input)).toBe(name)
  })
})

describe('lowercase and idempotent', () => {
  it.each(accepted)('$kind $input', ({ kind, input }) => {
    const once = normalizeProfileValue(kind, input)
    expect(once).toBe(once.toLowerCase())
    expect(normalizeProfileValue(kind, once)).toBe(once)
  })
  it('İ lowercases to a letter and a mark, and stays put', () => {
    const once = normalizeProfileValue('linkedin', 'İlker')
    expect(once).toBe(once.toLowerCase())
    expect(normalizeProfileValue('linkedin', once)).toBe(once)
  })
})
