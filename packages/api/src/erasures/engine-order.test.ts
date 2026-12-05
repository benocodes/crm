import { describe, expect, it } from 'vitest'
import { deleteLayers } from './engine-plan.js'

// [[CORE893]] P3 (893.27): the order of the deletes within one unit. Rows that require one another cannot be made through the API, so the order is
// proven on the function.
const records = (...names: string[]) => names.map((name) => ({ type: name.slice(0, 1), id: name }))
/** `from>to`: `from` has a required reference to `to`. */
const requiredBy = (...edges: string[]) => {
  const by = new Map<string, Set<string>>()
  for (const edge of edges) {
    const [from, to] = edge.split('>') as [string, string]
    by.set(to, (by.get(to) ?? new Set()).add(from))
  }
  return by
}
const ids = (layers: { id: string }[][]) => layers.map((layer) => layer.map((r) => r.id).sort())

describe('the order of a unit’s deletes', () => {
  it('takes each record after what requires it, record by record where two tables point both ways', () => {
    expect(ids(deleteLayers(records('a1', 'a2', 'b1', 'b2'), requiredBy('a1>b1', 'b2>a2')))).toEqual([
      ['a1', 'b2'],
      ['a2', 'b1'],
    ])
  })

  it('takes records that require one another together, after what requires them and before what they require', () => {
    const order = deleteLayers(records('a0', 'a1', 'a2', 'a3'), requiredBy('a1>a2', 'a2>a1', 'a3>a1', 'a2>a0'))
    expect(ids(order)).toEqual([['a3'], ['a1', 'a2'], ['a0']])
  })
})
