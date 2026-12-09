// Test-only ([[CORE930]]): the engines' four calls, wrapped to record, to run a hook before each and to answer in their place. A suite wires it with
//   vi.mock('../connections/purge-engine.js', async (orig) => (await import('../test/job-engine-spy.js')).wrapPurge(await orig()))
// and the same for the erasure engine; the state is this module's, shared by the mock factories and the suite.
export type Phase = 'rows' | 'objects'
export const spy = {
  calls: [] as Array<{ job: 'purge' | 'erasure'; phase: Phase }>,
  before: null as null | ((job: 'purge' | 'erasure', phase: Phase) => void | Promise<void>),
  /** An answer to give instead of calling the engine (its `phase`); undefined runs the engine. */
  answer: null as null | ((job: 'purge' | 'erasure', phase: Phase) => string | undefined),
  after: null as null | ((job: 'purge' | 'erasure', phase: Phase, out: { phase: string }) => void | Promise<void>),
  reset() {
    spy.calls = []
    spy.before = null
    spy.answer = null
    spy.after = null
  },
}
const wrap =
  (job: 'purge' | 'erasure', phase: Phase, f: (...args: any[]) => Promise<{ phase: string }>) =>
  async (...args: any[]) => {
    spy.calls.push({ job, phase })
    await spy.before?.(job, phase)
    const said = spy.answer?.(job, phase)
    const out = said === undefined ? await f(...args) : { phase: said }
    await spy.after?.(job, phase, out)
    return out
  }
export const wrapPurge = (real: any) => ({
  ...real,
  runPurge: wrap('purge', 'rows', real.runPurge),
  runPurgeObjects: wrap('purge', 'objects', real.runPurgeObjects),
})
export const wrapErasure = (real: any) => ({
  ...real,
  runErasure: wrap('erasure', 'rows', real.runErasure),
  runErasureObjects: wrap('erasure', 'objects', real.runErasureObjects),
})
