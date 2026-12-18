// CHN1068 groups 2, 3 and 6 (the load-time half): the real generator and the real bundler over the real core, started in Miniflare (workerd); and the generated entry and its digest.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addConnector, connectorSource } from './test-kit.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { buildInstanceWorker, entrySource, prepareWorker, workerLine, type PreparedWorker } from './worker-build.js'

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

const folder = (connectors: Record<string, string> = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), 'chn1068-folder-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  for (const [id, text] of Object.entries(connectors)) addConnector(dir, REAL_VERSION, id, text)
  return dir
}

interface Started {
  mf: Miniflare
  logs: string[]
}
/** The bundle in workerd as a deploy attaches it: the module, the schema Text module beside it, both Workflow classes bound. `withDatabases: false` binds no database at all. */
async function start(w: PreparedWorker, o: { withDatabases?: boolean } = {}): Promise<Started> {
  const logs: string[] = []
  const root = mkdtempSync(join(tmpdir(), 'chn1068-mf-'))
  dirs.push(root)
  const mf = new Miniflare({
    port: 0,
    modules: [
      { type: 'ESModule', path: join(root, 'worker.js'), contents: readFileSync(w.bundle, 'utf8') },
      { type: 'Text', path: join(root, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
    ],
    modulesRoot: root,
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    ...(o.withDatabases === false
      ? {}
      : {
          d1Databases: { DB: 'chn1068-db', CONTROL_DB: 'chn1068-control' },
          d1Persist: join(root, 'd1'),
          r2Persist: false,
          r2Buckets: ['BODIES'],
        }),
    workflows: {
      GMAIL_SYNC: { name: 'chn1068-gmail', className: 'GmailSyncWorkflow' },
      JOBS: { name: 'chn1068-jobs', className: 'JobWorkflow' },
    },
    workflowsPersist: false,
    bindings: {
      AUTH_PROVIDER: o.withDatabases === false ? 'better-auth' : '',
      PUBLIC_BASE_URL: 'https://api.example.test',
      CORS_ALLOWED_ORIGINS: '',
      VERSION: '0.0.0',
      COMMIT: 'abc',
    },
    handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
      stdout.on('data', (d: Buffer) => logs.push(String(d)))
      stderr.on('data', (d: Buffer) => logs.push(String(d)))
    },
    outboundService: () => new Response('no network', { status: 502 }),
  })
  return { mf, logs }
}

const MARKER = 'CHN1068-LOAD-MARKER'

describe('CHN1068 group 2: the composed bundle in workerd', () => {
  it.each([
    ['no connector', {}, false],
    ['one fixture connector', { probe: connectorSource('probe', `console.log('${MARKER}')`) }, true],
  ] as const)(
    '%s: /health answers, both Workflow classes bind, and the connector module is evaluated exactly when installed',
    async (_label, files, installed) => {
      const dir = folder(files)
      const w = prepareWorker(realCoreDeps(pkg, dir), dir)
      expect(w.connectors).toEqual(installed ? ['probe'] : [])
      const { mf, logs } = await start(w)
      try {
        await mf.ready
        const res = await mf.dispatchFetch('http://localhost/health')
        // The composition loaded (an unmigrated database answers in the body, never with a crash): a JSON health body.
        expect((res.headers.get('content-type') ?? '').includes('json'), `${res.status}`).toBe(true)
        expect(await res.json()).toMatchObject({ version: '0.0.0' })
        // Both Workflow classes bound: Miniflare refuses to start otherwise, and they are exported by the bundle.
        expect(readFileSync(w.bundle, 'utf8')).toMatch(/export\s*\{[^}]*GmailSyncWorkflow[^}]*JobWorkflow/s)
        expect(logs.join('').includes(MARKER)).toBe(installed)
      } finally {
        await mf.dispose()
      }
    },
    120_000,
  )

  it('#522: a cold unauthenticated /mcp request is answered 401 with no database bound, so the composition (which needs one) was never loaded', async () => {
    const dir = folder({ probe: connectorSource('probe') })
    const w = prepareWorker(realCoreDeps(pkg, dir), dir)
    const { mf } = await start(w, { withDatabases: false })
    try {
      await mf.ready
      const res = await mf.dispatchFetch('http://localhost/mcp', { method: 'POST', body: '{}' })
      expect(res.status).toBe(401)
    } finally {
      await mf.dispose()
    }
  }, 120_000)
})

describe('CHN1068 group 6: a connector that fails at load', () => {
  // Through `globalThis`: wrangler's build replaces the literal `navigator.userAgent` with "Cloudflare-Workers", which would throw in the reader's Node child too.
  const THROWS = `if (globalThis.navigator?.userAgent === 'Cloudflare-Workers') throw new Error('CHN1068 probe failed at load')`
  it('passes the reader (Node loads it quietly), and the composed bundle does not start in workerd, with its error', async () => {
    const dir = folder({ probe: connectorSource('probe', THROWS) })
    const w = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(w.connectors).toEqual(['probe'])
    const { mf, logs } = await start(w)
    let failure = ''
    try {
      await mf.ready
      const res = await mf.dispatchFetch('http://localhost/health')
      failure = `${res.status} ${await res.text()}`
      expect(res.status).toBeGreaterThanOrEqual(500)
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(`${failure}\n${logs.join('')}`).toContain('CHN1068 probe failed at load')
  }, 120_000)
})

describe('CHN1068 group 3: the generated entry and its digest', () => {
  const A = connectorSource('alpha')
  const B = connectorSource('beta')
  it('lists each connector file once, in order, and re-exports core’s Workflow classes (0, 1 and 2 connectors)', () => {
    const cases: [string[], number][] = [
      [[], 0],
      [['connectors/alpha.ts'], 1],
      [['connectors/alpha.ts', 'connectors/b/index.ts'], 2],
    ]
    for (const [files, n] of cases) {
      const text = entrySource(
        '/f',
        files.map((file) => ({ id: file, file })),
      )
      expect([...text.matchAll(/^import connector\d+ from "(.+)"$/gm)].map((m) => m[1])).toEqual(
        files.map((f) => `/f/${f}`),
      )
      expect(text).toContain('export { GmailSyncWorkflow, JobWorkflow }')
      expect(text).toContain(
        `createInstanceWorker([${Array.from({ length: n }, (_, i) => `connector${i}`).join(', ')}])`,
      )
    }
  })
  it('the same folder built twice gives one digest; a changed connector file or a changed core gives another', () => {
    const dir = folder({ alpha: A, beta: B })
    const deps = realCoreDeps(pkg, dir)
    const first = prepareWorker(deps, dir)
    expect(first.connectors).toEqual(['alpha', 'beta'])
    expect(prepareWorker(deps, dir).digest).toBe(first.digest)
    writeFileSync(join(dir, 'connectors', 'beta.ts'), connectorSource('beta', "console.log('changed')"))
    const changedConnector = prepareWorker(deps, dir)
    expect(changedConnector.digest).not.toBe(first.digest)
    // A core with other bytes (the same entry, the same connectors).
    const core = join(pkg, 'worker', 'core.js')
    const original = readFileSync(core, 'utf8')
    writeFileSync(core, `${original}\nglobalThis.__chn1068_other_core = true\n`)
    try {
      expect(prepareWorker(deps, dir).digest).not.toBe(changedConnector.digest)
    } finally {
      writeFileSync(core, original)
    }
  }, 120_000)
  it('the plan line prints the size, the connectors, and unchanged or changed against the live digest', () => {
    const w: PreparedWorker = {
      bundle: '/x',
      digest: 'abcd1234abcd1234',
      size: 2048,
      connectors: ['alpha', 'beta'],
      workflows: [],
    }
    expect(workerLine(w, null)).toBe('worker: bundle abcd1234abcd1234 (2 KiB), connectors: alpha, beta')
    expect(workerLine(w, 'abcd1234abcd1234')).toMatch(/, unchanged$/)
    expect(workerLine(w, 'ffffffffffffffff')).toMatch(/, changed$/)
    expect(workerLine({ ...w, connectors: [] }, undefined)).toContain('no connector')
  })
  it('a folder with no connector builds core alone, with no kit and no connector read', () => {
    const dir = folder()
    const w = buildInstanceWorker(realCoreDeps(pkg, dir), dir, [])
    expect(w.connectors).toEqual([])
    mkdirSync(join(dir, 'connectors'))
    expect(prepareWorker(realCoreDeps(pkg, dir), dir).digest).toBe(w.digest)
  })
})
