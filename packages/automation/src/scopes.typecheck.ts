// Type-level tests (DX993 D3 to D6), run by `pnpm -C packages/automation typecheck`. Each negative has a positive sibling.
import type { OperationTable } from '@vibase/sdk'
import { defineAutomation } from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// A map as `vibase gen types` writes it, with the cases the matrix needs.
type Shape<
  N extends string,
  M extends string,
  Scope extends string | null,
  Rest extends object = Record<never, never>,
> = Omit<
  {
    namespace: N
    method: M
    args: { id: string }
    result: { name: string }
    proposable: false
    paginated: false
    scope: Scope
  },
  keyof Rest
> &
  Rest
type FixtureOps = {
  'items.get': Shape<'items', 'get', 'items:read'>
  'items.schema': Shape<'items', 'schema', 'items:read_metadata'>
  'items.list': Shape<'items', 'list', 'items:read', { paginated: true; item: { name: string } }>
  'items.create': Shape<'items', 'create', 'items:write', { proposable: true }>
  'logs.get': Shape<'logs', 'get', 'logs:read'>
  'blocked.create': Shape<'blocked', 'create', 'blocked:write', { also_scope: 'conns:write' }>
  'requests.approve': Shape<'requests', 'approve', null>
  'events.list': Shape<'events', 'list', 'events:read'>
  'action_requests.create': Shape<
    'action_requests',
    'create',
    null,
    {
      args: { operation: string; arguments: unknown; reason: string }
      result: { id: string; operation: string; arguments: unknown; reason: string }
    }
  >
  'old.get': Omit<Shape<'old', 'get', null>, 'scope'>
}
declare const fixture: OperationTable<FixtureOps>
// A map generated before DX993: no `scope` key anywhere.
type OldOps = { 'items.get': Omit<Shape<'items', 'get', null>, 'scope'> }
declare const oldMap: OperationTable<OldOps>
const env = { VIBASE_URL: 'u', VIBASE_API_KEY: 'k', WEBHOOK_SECRET: 's', AUTOMATION: {} as never }
const on = ['contact.created'] as const

// D3: the list is checked against the vocabulary, with literals only.
export const okScopes = defineAutomation({
  on,
  scopes: ['events:read', 'items:read', 'items:request_approval'],
  operations: fixture,
})
export const alsoScopeInVocabulary = defineAutomation({
  on,
  scopes: ['events:read', 'conns:write'],
  operations: fixture,
})
export const misspelt = defineAutomation({
  on,
  // @ts-expect-error a misspelt scope
  scopes: ['events:read', 'item:read'],
  operations: fixture,
})
export const unknownResource = defineAutomation({
  on,
  // @ts-expect-error a resource no operation names
  scopes: ['events:read', 'nothing:read'],
  operations: fixture,
})
declare const loose: string[]
export const nonLiteral = defineAutomation({
  on,
  // @ts-expect-error a string[] is not a list of literals
  scopes: loose,
  operations: fixture,
})
export const noProposal = defineAutomation({
  on,
  // @ts-expect-error logs has no proposable operation
  scopes: ['events:read', 'logs:request_approval'],
  operations: fixture,
})
const SCOPES = ['events:read', 'items:read'] as const
export const asConst = defineAutomation({ on, scopes: SCOPES, operations: fixture })
// an old map checks nothing about the vocabulary
export const oldMapAnyString = defineAutomation({
  on,
  scopes: ['events:read', 'whatever:you-like'],
  operations: oldMap,
})
export const oldMapMustStillHaveEvents = defineAutomation({
  on,
  // @ts-expect-error events:read is required for every map
  scopes: ['whatever:you-like'],
  operations: oldMap,
})
// a workspace's custom object scope compiles with the workspace map: see the example's workspace.typecheck below.

// D4: events:read is required.
export const withoutEvents = defineAutomation({
  on,
  // @ts-expect-error without events:read no event is delivered
  scopes: ['items:read'],
  operations: fixture,
})
export const emptyScopes = defineAutomation({
  on,
  // @ts-expect-error an empty list has no events:read
  scopes: [],
  operations: fixture,
})
export const builtInNeedsEvents = defineAutomation({
  on,
  // @ts-expect-error built-in map too
  scopes: ['contacts:read'],
})
export const builtInOk = defineAutomation({ on, scopes: ['events:read', 'contacts:read'] })

// D5: the narrowed client. A matrix, one case each.
const reader = defineAutomation({ on, scopes: ['events:read', 'items:read'], operations: fixture }).client(env)
export async function granted() {
  const item: { name: string } = await reader.items.get({ id: 'x' })
  const names: string[] = []
  for await (const row of reader.items.list.all({ id: 'x' })) names.push(row.name)
  return [item, names]
}
export const missingKey: Equals<typeof reader.items.create, { readonly 'missing scope': 'items:write' }> = true
export function ungranted() {
  // @ts-expect-error items:write is not granted
  reader.items.create({ id: 'x' })
  // @ts-expect-error logs:read is not granted
  reader.logs.get({ id: 'x' })
  // @ts-expect-error .all follows its member: items.list is paginated, but items:read is not granted by items:write
  writer.items.list.all({ id: 'x' })
}
// read grants read_metadata
export const metadata: Promise<{ name: string }> = reader.items.schema({ id: 'x' })
// write grants request_approval (and not read)
const writer = defineAutomation({ on, scopes: ['events:read', 'items:write'], operations: fixture }).client(env)
export function writeCloses() {
  writer.items.create({ id: 'x' })
  // @ts-expect-error write does not grant read
  writer.items.get({ id: 'x' })
  // @ts-expect-error write does not grant read_metadata
  writer.items.schema({ id: 'x' })
}
// a null-scope member is callable with any list
export const nullScope = reader.requests.approve({ id: 'x' })
// an also_scope member is callable with only the alternative, and not without it
const alt = defineAutomation({ on, scopes: ['events:read', 'conns:write'], operations: fixture }).client(env)
export const viaAlternative = alt.blocked.create({ id: 'x' })
export function noAlternative() {
  // @ts-expect-error neither blocked:write nor conns:write is granted
  reader.blocked.create({ id: 'x' })
}
// a member of an old map is callable
export const oldMember = defineAutomation({ on, scopes: ['events:read'], operations: oldMap })
  .client(env)
  .items.get({ id: 'x' })

// D6: .propose is gated on the target's request_approval, independent of the direct call.
const proposer = defineAutomation({
  on,
  scopes: ['events:read', 'items:request_approval'],
  operations: fixture,
}).client(env)
export function proposeOnly() {
  proposer.items.create.propose({ id: 'x' }, { reason: 'r' })
  // @ts-expect-error only request_approval: the direct call is not allowed
  proposer.items.create({ id: 'x' })
}
export function proposeAndDirect() {
  writer.items.create({ id: 'x' })
  writer.items.create.propose({ id: 'x' }, { reason: 'r' })
}
export function readOnlyNeither() {
  // @ts-expect-error read only: no direct call
  reader.items.create({ id: 'x' })
  // @ts-expect-error read only: no propose
  reader.items.create.propose({ id: 'x' }, { reason: 'r' })
}
