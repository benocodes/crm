// Test-only ([[CHN870]] D18, [[CORE898]]): a D1 whose batches that insert into `table` all wait until two of them have arrived: both requests have then read
// before either commits.
import type { D1Like, D1PreparedLike } from '@vibase/storage-d1'

export function barrier(real: D1Like, table: string) {
  const insert = new RegExp(`insert into "${table}"`, 'i')
  const sqlOf = new WeakMap<object, string>()
  let waiting: (() => void)[] = []
  let arrived = 0
  const gate: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      if (arrived < 2 && statements.some((s) => insert.test(sqlOf.get(s) ?? ''))) {
        arrived++
        if (arrived === 2) for (const go of waiting) go()
        else await new Promise<void>((go) => (waiting = [...waiting, go]))
      }
      return real.batch(statements)
    },
  } as D1Like
  return { gate, arrived: () => arrived }
}
