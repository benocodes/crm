// `defineAutomation` (DX991 D2): the declaration, which is also the Worker's default handler.
import type { BuiltInEvents, BuiltInOperations, OperationMap } from '@vibase/sdk'
import { makeClient } from './client.js'
import { createReceiver } from './receiver.js'
import type { AutomationConfig, AutomationDeclaration, RequireEventsRead, ScopeOf } from './types.js'

const fail = (field: string, problem: string): never => {
  throw new Error(`defineAutomation: ${field} ${problem}`)
}

export function defineAutomation<
  M = BuiltInEvents,
  Ops extends OperationMap = BuiltInOperations,
  const On extends readonly (keyof M & string)[] = readonly (keyof M & string)[],
  const Scopes extends readonly ScopeOf<Ops>[] = readonly ScopeOf<Ops>[],
>(config: AutomationConfig<M, Ops, On, Scopes> & RequireEventsRead<Scopes>): AutomationDeclaration<M, Ops, On, Scopes> {
  const { on, scopes, when, operations } = config as {
    on: unknown
    scopes: unknown
    when?: (event: never) => boolean
    operations?: never
  }
  if (!Array.isArray(on) || on.length === 0 || on.some((t) => typeof t !== 'string' || t === ''))
    fail('on', 'must be a non-empty list of event types')
  const types = on as string[]
  const repeated = types.find((t, i) => types.indexOf(t) !== i)
  if (repeated !== undefined) fail('on', `names "${repeated}" more than once`)
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string')) fail('scopes', 'must be a list of strings')
  if (when !== undefined && typeof when !== 'function') fail('when', 'must be a function')

  const frozenOn = Object.freeze([...types])
  const frozenScopes = Object.freeze([...(scopes as string[])])
  const declaration = {
    kind: 'vibase.automation' as const,
    version: 1 as const,
    on: frozenOn,
    scopes: frozenScopes,
    ...(when ? { when } : {}),
    fetch: createReceiver({ on: frozenOn, when }),
    client: (env: { VIBASE_URL: string; VIBASE_API_KEY: string }) => makeClient<Ops>(env, operations),
  }
  return Object.freeze(declaration) as unknown as AutomationDeclaration<M, Ops, On, Scopes>
}
