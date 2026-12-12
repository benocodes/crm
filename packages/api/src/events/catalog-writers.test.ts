// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings here are source text the scan reads, `${` included
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { workspaceRegistry } from '../test/event-catalog-kit.js'
import { scanWriters, type Source, type WriterScan } from '../test/event-writer-scan.js'

// [[DX990]] D2: the proof that the event catalog is complete. Every `eventStatement`/`eventSetStatement` call in `packages/api/src` is read from
// the source: the type it writes must be in the catalog. A `type` the scan cannot read is refused, so a new writer cannot slip past it.
const SRC = fileURLToPath(new URL('../', import.meta.url))

function sources(): Source[] {
  const out: Source[] = []
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, d.name)
      if (d.isDirectory()) {
        if (d.name !== 'test') walk(full)
      } else if (/\.ts$/.test(d.name) && !/\.(test|suite|typecheck)\.ts$|\.d\.ts$/.test(d.name))
        out.push({ path: relative(SRC, full), text: readFileSync(full, 'utf-8') })
    }
  }
  walk(SRC)
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

/**
 * A `${x.eventName}.<action>` template names its resource at run time: this says which resource types reach each one (keyed `file receiver`).
 * `generated`: the definition's own generated write, which the catalog derives from the definition, so there is nothing to compare.
 * A new template site fails the scan until it is listed here.
 */
const REACHES: Record<string, readonly string[] | 'generated'> = {
  'storage/crud.ts def': 'generated',
  'identity/cascades.ts c.parent': 'generated',
  'identity/cascades.ts k.child': ['contact', 'deal', 'identity', 'pipeline_stage'],
  // The contact references merge re-points: identities, and a built-in's `__c` fields (custom objects generate every write).
  'identity/merge.ts entry.def': ['identity', 'contact', 'company', 'deal', 'task'],
  'erasures/engine.ts calendarEvents': ['calendar_event'],
  'erasures/engine.ts def': ['contact', 'company', 'deal', 'task'],
  'erasures/request.ts def': ['contact', 'identity'],
  'connections/purge-engine.ts calendarEvents': ['calendar_event'],
  'resources/interaction-log.ts def': ['interaction'],
  'resources/calendar-events.ts def': ['calendar_event'],
  'jobs/job-runner.ts def': ['connection_purge', 'erasure'],
}

const registry = workspaceRegistry()
const invisible = new Set([...registry.eventTypes()].filter(([, d]) => 'invisible' in d).map(([resource]) => resource))
const catalog = () => registry.eventCatalog()
const scan = (files: readonly Source[], from = catalog()): WriterScan =>
  scanWriters(files, { catalog: from, invisible, reaches: REACHES })
const without = (resource: string, action: string) =>
  new Map([...catalog()].map(([r, actions]) => [r, r === resource ? actions.filter((a) => a !== action) : actions]))

describe('every event type a writer can emit is in the catalog (D2)', () => {
  it("finds today's writers and none of them is outside the catalog", () => {
    const result = scan(sources())
    expect(result.problems).toEqual([])
    expect(result.writers).toBeGreaterThan(50)
    expect(result.emitted).toEqual(
      expect.arrayContaining(['deal.stage_changed', 'contact.merged', 'membership.created']),
    )
    // Every listed template site is still in the source.
    expect(result.reached.sort()).toEqual(Object.keys(REACHES).sort())
  })

  it('only the invisible types are emitted and left out', () => {
    expect([...new Set(scan(sources()).hidden)].sort()).toEqual(['action_execution', 'action_request'])
  })

  it('fails, naming the writer file, when a declared action is dropped from the catalog', () => {
    expect(scan(sources(), without('deal', 'stage_changed')).problems).toEqual([
      expect.stringMatching(/^deals\/move-stage\.ts:\d+ writes deal\.stage_changed, which the catalog lacks$/),
    ])
  })

  it('fails when a template site writes an action one of its resource types lacks', () => {
    expect(scan(sources(), without('calendar_event', 'updated')).problems).toEqual(
      expect.arrayContaining([expect.stringMatching(/calendar-events\.ts:\d+ writes calendar_event\.updated/)]),
    )
  })
})

describe('what the scan refuses', () => {
  const writer = (type: string, resourceType = "'deal'") => [
    {
      path: 'x/writer.ts',
      text: `function write(qc, a) {\n  return eventStatement(qc, {\n    id: a.id,\n    type: ${type},\n    resourceType: ${resourceType},\n  })\n}\n`,
    },
  ]

  it.each([
    ["['deal', a.action].join('.')"],
    ['a.type'],
    ['`deal.${a.action}`'],
    ['`${a.resource}.updated`'],
    ['makeType(a)'],
    ["a.won ? 'deal.updated' : a.type"],
  ])('a computed type: %s', (type) => {
    expect(scan(writer(type)).problems).toEqual([
      expect.stringContaining('x/writer.ts:2 writes a type the scan cannot read'),
    ])
  })

  it('a template site nobody listed', () => {
    expect(scan(writer('`${def.eventName}.updated`', 'def.eventName')).problems).toEqual([
      expect.stringContaining('x/writer.ts:2 writes `${def.eventName}.updated`: list in REACHES'),
    ])
  })

  it('a type of a resource that is neither catalogued nor invisible', () => {
    expect(scan(writer("'gadget.created'", "'gadget'")).problems).toEqual([
      'x/writer.ts:2 writes gadget.created, which the catalog lacks',
    ])
  })

  it('an argument that is not an object literal, and an import under another name', () => {
    expect(scan([{ path: 'x/a.ts', text: 'eventStatement(qc, args)\n' }]).problems).toEqual([
      expect.stringContaining('x/a.ts:1'),
    ])
    expect(
      scan([{ path: 'x/b.ts', text: "import { eventStatement as emit } from '../outbox.js'\n" }]).problems,
    ).toEqual([expect.stringContaining('x/b.ts')])
  })

  it('reads the forms a writer may use: a literal, a same-file const, a ternary and a constant table', () => {
    const text = `const TYPES = { made: 'deal.created', changed: 'deal.updated' } as const
function a(qc) {
  eventStatement(qc, { type: 'deal.stage_changed', resourceType: 'deal' })
  eventStatement(qc, { type: TYPES[kind], resourceType: 'deal' })
  const type = won ? 'deal.updated' : 'deal.deleted'
  eventSetStatement(qc, { type, resourceType: 'deal', rows: [] })
}
`
    const result = scan([{ path: 'x/c.ts', text }])
    expect(result.problems).toEqual([])
    expect([...new Set(result.emitted)].sort()).toEqual([
      'deal.created',
      'deal.deleted',
      'deal.stage_changed',
      'deal.updated',
    ])
  })

  it('does not take a const from another function for a parameter', () => {
    const text = `function a() {
  const type = 'deal.updated'
}
function b(qc, type) {
  eventStatement(qc, { type, resourceType: 'deal' })
}
`
    expect(scan([{ path: 'x/d.ts', text }]).problems).toEqual([expect.stringContaining('cannot read')])
  })
})
