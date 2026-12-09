import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CHN868]], [[CHN870]] (860.18, P6): who may run a purge. Outside tests, `runNextJob` is called from exactly two sites, the purge stage of
// `railScheduled` and the kick a purge request registers on `waitUntil` (`purgeKick`), and the runner stays the engine's only caller.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const ENGINE = 'api/src/connections/purge-engine.ts'
const RUNNER = 'api/src/jobs/job-runner.ts'
/** The package's public entry, which re-exports the runner for the Worker. */
const ENTRY = 'api/src/index.ts'
const COMPOSE = 'server-d1/src/compose.ts'

const IMPORT_RUNNER = /(?:from|import)\s*\(?\s*['"][^'"]*job-runner(?:\.js)?['"]/
const NAME_RUNNER = /\brunNextJob\b/
const CALL_RUNNER = /\brunNextJob\s*\(/g
const USE_ENGINE = /(?:from|import)\s*\(?\s*['"][^'"]*purge-engine(?:\.js)?['"]|\brunPurge(?:Objects)?\s*\(/
/** [[CORE900]]: the erasure engine's two calls, which delete rows and R2 objects that cannot be recalled. */
const ERASURE_ENGINE = 'api/src/erasures/engine.ts'
const NAME_ERASURE = /\brunErasure(?:Objects)?\b/
const IMPORT_ERASURE = /(?:from|import)\s*\(?\s*['"][^'"]*erasures\/engine(?:\.js)?['"]/

/** Source without comment lines, so a comment may name the runner. */
const code = (file: string) =>
  readFileSync(join(PACKAGES, file), 'utf-8')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n')

function sources(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(tsx?|mts|cts|mjs|js)$/.test(entry.name)) out.push(path)
    }
  }
  for (const pkg of readdirSync(PACKAGES)) for (const folder of ['src', 'scripts']) walk(join(PACKAGES, pkg, folder))
  return out.map((p) => relative(PACKAGES, p).split(sep).join('/'))
}

const production = () => {
  const files = sources().filter((f) => !/\.(test|suite)\.tsx?$/.test(f) && !f.split('/').includes('test'))
  expect(files.length).toBeGreaterThan(200)
  return files
}
const matching = (use: RegExp) => production().filter((f) => use.test(code(f)))
const callsIn = (file: string) => code(file).match(CALL_RUNNER)?.length ?? 0

describe('the callers of the purge runner', () => {
  it('the module is imported by the package entry, which only re-exports it, and by the step and the dispatcher built on its shared parts', () => {
    expect(matching(IMPORT_RUNNER).sort()).toEqual(
      [ENTRY, 'api/src/jobs/job-dispatch.ts', 'api/src/jobs/job-step.ts'].sort(),
    )
    expect(callsIn(ENTRY)).toBe(0)
  })

  it('only the runner, the entry and the Worker composition name runNextJob', () => {
    expect(matching(NAME_RUNNER).sort()).toEqual([ENTRY, RUNNER, COMPOSE].sort())
  })

  it('it is called twice outside its own module: by the kick and by the purge stage of railScheduled', () => {
    const called = production().filter((f) => f !== RUNNER && callsIn(f) > 0)
    expect(called).toEqual([COMPOSE])
    expect(callsIn(COMPOSE)).toBe(2)
    const source = code(COMPOSE)
    const calls = [...source.matchAll(CALL_RUNNER)].map((m) => m.index)
    /** The body of a function of the composition: from its declaration to the next one at the same depth. */
    const bodyOf = (name: string) => {
      const start = source.indexOf(`async function ${name}(`)
      expect(start, name).toBeGreaterThan(0)
      const end = source.indexOf('\n  }\n', start)
      expect(end, name).toBeGreaterThan(start)
      return [start, end] as const
    }
    for (const [name, at] of [
      ['purgeKick', calls[0]!],
      ['railScheduled', calls[1]!],
    ] as const) {
      const [start, end] = bodyOf(name)
      expect(at, name).toBeGreaterThan(start)
      expect(at, name).toBeLessThan(end)
    }
  })

  it('the kick is only ever handed to waitUntil, never awaited by a handler', () => {
    // Its declaration and the one closure handed to the app as `purgeKick`.
    expect(code(COMPOSE).match(/\bpurgeKick\(/g)).toHaveLength(2)
    expect(code(COMPOSE)).toContain('purgeKick: () => purgeKick(binding)')
    const app = code('api/src/rest/app.ts')
    expect(app.match(/\binjected\.purgeKick\b/g)).toHaveLength(2)
    expect(app).toContain('c.executionCtx.waitUntil(injected.purgeKick())')
  })

  it('and the runner is the only caller of the engine', () => {
    expect(matching(USE_ENGINE).sort()).toEqual([ENGINE, RUNNER])
  })

  it('and of the erasure engine: nothing else imports it or names its calls', () => {
    // `./engine.js` is a sibling import only from the erasures folder.
    const importers = production().filter(
      (f) =>
        IMPORT_ERASURE.test(code(f)) ||
        (f.startsWith('api/src/erasures/') && /['"]\.\/engine(?:\.js)?['"]/.test(code(f))),
    )
    expect(importers).toEqual([RUNNER])
    expect(matching(NAME_ERASURE).sort()).toEqual([ERASURE_ENGINE, RUNNER])
  })

  it.each([
    ["import { runNextJob } from './jobs/job-runner.js'"],
    ["export * from './jobs/job-runner.js'"],
    ["const m = await import('../jobs/job-runner.js')"],
  ])('the import pattern catches %s', (line) => {
    expect(IMPORT_RUNNER.test(line)).toBe(true)
  })
})

// [[CORE930]] P4, [[CORE931]] P4 ([[CORE919]] D3): the dispatcher and the orchestrator are built and the orchestrator reaches the Worker's `JobWorkflow`, but nothing dispatches: no production
// module calls `dispatchJob`, and the tick's job stage, `purgeKick` and `runNextJob` are the pins above, unchanged. #941 wires the tick and the requests and deletes the dispatcher half of this describe (it is meant to break there).
describe('the dispatcher is dormant, the orchestrator is reached only by the Worker class (CORE930 P4, CORE931 P4)', () => {
  const DISPATCH = 'api/src/jobs/job-dispatch.ts'
  const STEP = 'api/src/jobs/job-step.ts'
  const WORKFLOW = 'api/src/jobs/workflow-run.ts'
  /** [[CORE931]] D1: the composition builds the runtime and calls the orchestrator; the class calls the composition's method of the same name. */
  const KLASS = 'server-d1/src/job-workflow.ts'
  const named = (name: string) => matching(new RegExp(`\\b${name}\\b`)).sort()
  /** The files that call `name(...)` outside the module that declares it. */
  const callers = (name: string, own: string) =>
    production()
      .filter((f) => f !== own)
      .filter((f) => new RegExp(`\\b${name}\\s*\\(`).test(code(f)))
      .sort()
  it('dispatchJob is named by its module and the entry alone, and called by nothing', () => {
    expect(named('dispatchJob')).toEqual([DISPATCH, ENTRY].sort())
    expect(callers('dispatchJob', DISPATCH)).toEqual([])
  })
  it('runJobWorkflow is named by its module, the entry, the composition and the Worker class; only the composition calls the orchestrator and only the class calls the composition', () => {
    expect(named('runJobWorkflow')).toEqual([WORKFLOW, ENTRY, COMPOSE, KLASS].sort())
    expect(callers('runJobWorkflow', WORKFLOW)).toEqual([COMPOSE, KLASS].sort())
    // The orchestrator is imported from the package, by the composition alone.
    const importers = production().filter((f) =>
      /import\s*{[^}]*\brunJobWorkflow\b[^}]*}\s*from\s*'@vibase\/api'/.test(code(f)),
    )
    expect(importers).toEqual([COMPOSE])
  })
  it('runJobStep and finishJob are named by the step module, the orchestrator and the entry', () => {
    expect(named('runJobStep')).toEqual([STEP, WORKFLOW, ENTRY].sort())
    expect(named('finishJob')).toEqual([STEP, WORKFLOW, ENTRY].sort())
  })
  it('the Worker entry exports the class that the composition serves, and nothing else creates an instance of JOBS', () => {
    expect(code('server-d1/src/worker.ts')).toContain("export { JobWorkflow } from './job-workflow.js'")
    // `create` on the binding is reached only through `createInstance` (the dispatcher's and the chain step's), which no production code outside the jobs folder calls.
    expect(production().filter((f) => !f.startsWith('api/src/jobs/') && /\bcreateInstance\b/.test(code(f)))).toEqual([])
  })
})
