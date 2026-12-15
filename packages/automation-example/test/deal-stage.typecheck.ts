// Type-level tests of `src/deal-stage.ts` (DX997 group 3), run by `pnpm -C packages/automation-example typecheck`: the workspace's own field is typed, a misspelling and a type outside `on` are refused.
// Each negative has a positive sibling; a `@ts-expect-error` that stops erroring is itself an error.
import { defineAutomation } from '@vibase/automation'
import type { AutomationEvent } from '@vibase/automation'
import automation from '../src/deal-stage.js'
import { workspaceEvents, workspaceOperations } from '../workspace/generated/operations.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

export function typedFields(event: AutomationEvent<typeof automation>) {
  const stage: string = event.payload.after.stage_id
  const before: string | null | undefined = event.payload.before?.stage_id
  const tier: Equals<typeof event.payload.after.renewal_tier__c, string | null> = true
  const owner: string | null = event.payload.after.account_owner__c
  // @ts-expect-error a misspelt workspace field
  event.payload.after.renewal_tire__c
  // @ts-expect-error a workspace field nobody declared
  event.payload.after.region__c
  // @ts-expect-error a type outside `on` is not a member of the payload's type
  if (event.payload.type === 'deal.created') return null
  return [stage, before, tier, owner]
}

export const positives = [
  // the same declaration over the built-in events has no such field
  defineAutomation({ on: ['deal.stage_changed'], scopes: ['events:read'], where: { amount_minor: { gte: 1 } } }),
  defineAutomation({
    on: ['deal.stage_changed'],
    scopes: ['events:read'],
    events: workspaceEvents,
    operations: workspaceOperations,
    where: { renewal_tier__c: 'strategic', amount_minor: { gte: 1 } },
    becomes: { account_owner__c: { not: { is: null } } },
  }),
]

export const misspeltOn = defineAutomation({
  // @ts-expect-error `on` names an event type the workspace does not have
  on: ['deal.stage_chaged'],
  scopes: ['events:read'],
  events: workspaceEvents,
})
export const builtInHasNoField = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  // @ts-expect-error the built-in deals.list has no workspace filter
  where: { renewal_tier__c: 'strategic' },
})
export const misspeltFilter = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  events: workspaceEvents,
  operations: workspaceOperations,
  // @ts-expect-error a misspelt workspace filter
  where: { renewal_tire__c: 'strategic' },
})
export const wrongOperatorOnWorkspaceField = defineAutomation({
  on: ['deal.stage_changed'],
  scopes: ['events:read'],
  events: workspaceEvents,
  operations: workspaceOperations,
  // @ts-expect-error renewal_tier__c is text: its operand is a string
  where: { renewal_tier__c: 3 },
})
