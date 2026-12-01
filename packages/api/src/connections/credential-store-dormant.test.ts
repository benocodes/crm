import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CORE760]]: the credential store is dormant. Connect, delete and the token resolver still use the CRM table, so nothing outside the port's declaration, the control store, composition
// and the test kits may build or call it. MEANT TO BREAK: the cycle that moves those paths onto the port (#762) deletes this file.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))

/** The port's declaration, its two package indexes, the control store that implements it and the composition that builds it. */
const ALLOWED = [
  'api/src/connections/credential-store.ts',
  'api/src/index.ts',
  'storage-d1/src/control-store.ts',
  'storage-d1/src/index.ts',
  'server-d1/src/compose.ts',
]
/** A builder or the port's type, an import of its declaration, or a call on a value named as a credential store. */
const USE =
  /\b(?:CredentialStore|credentialStore|credentialStoreFor)\b|\/credential-store(?:\.js)?['"]|\bcredentials\??\.(?:newest|insert|rotate|deleteOthers|deleteById|deleteAll)\(/

/** The source without its comments, by line: a comment may name the port. */
const code = (text: string): string =>
  text
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n')

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', '.wrangler', 'test', 'fixtures'].includes(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (/\.tsx?$/.test(name) && !/\.(test|suite|typecheck)\.tsx?$/.test(name)) yield path
  }
}

/** Every production source (and script and e2e) outside the allowed ones that builds or calls the port. */
function credentialStoreUsers(root: string): string[] {
  const out: string[] = []
  for (const pkg of readdirSync(root)) {
    for (const sub of ['src', 'scripts', 'e2e']) {
      let files: string[]
      try {
        files = [...sources(join(root, pkg, sub))]
      } catch (err) {
        if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) continue
        throw err
      }
      for (const file of files) {
        const rel = relative(root, file).split('\\').join('/')
        if (!ALLOWED.includes(rel) && USE.test(code(readFileSync(file, 'utf8')))) out.push(rel)
      }
    }
  }
  return out.sort()
}

const planted = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'credential-store-dormant-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return credentialStoreUsers(root)
}

describe('the credential store has no caller yet', () => {
  it('no source outside the declaration, the control store, composition and the test kits builds or calls it', () => {
    expect(credentialStoreUsers(PACKAGES)).toEqual([])
  })

  it('the scan is not vacuous: every allowed file exists, and the builders are in the control store and composition', () => {
    for (const path of ALLOWED) expect(statSync(join(PACKAGES, path)).isFile(), path).toBe(true)
    for (const path of ['storage-d1/src/control-store.ts', 'server-d1/src/compose.ts'])
      expect(USE.test(code(readFileSync(join(PACKAGES, path), 'utf8'))), path).toBe(true)
  })

  it.each([
    ['the type', "import type { CredentialStore } from '../connections/port.js'"],
    ['the builder', 'const s = credentialStore(handle, org)'],
    ['the composed builder', 'const s = credentialStoreFor(env, org)'],
    ['an import of the declaration', "import type { NewCredential } from '../connections/credential-store.js'"],
    ['a call on a store', 'await deps.credentials.deleteAll(id)'],
    ['a call behind a URL string', "const u = 'https://x.test'; await d.credentials?.newest(id)"],
  ])('sees %s in an operation module', (_label, line) => {
    expect(planted({ 'api/src/connections/operations.ts': line })).toEqual(['api/src/connections/operations.ts'])
  })

  it('ignores comments, tests and test kits', () => {
    expect(
      planted({
        'api/src/contacts/list.ts': [
          '// the CredentialStore holds it',
          '/** Not the CredentialStore. */',
          '/*',
          ' * credentialStore(',
          ' */',
          'const x = 1 // credentialStore',
        ].join('\n'),
        'api/src/contacts/list.test.ts': 'credentialStore(handle, org)',
        'api/src/test/engines.ts': 'credentialStore(handle, org)',
      }),
    ).toEqual([])
  })
})
