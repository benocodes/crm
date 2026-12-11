// Type-level tests (DX990 D6, D7): run by `pnpm -C packages/sdk typecheck`, over the committed workspace map generated from
// `generate/fixtures/workspace.schema.json`. Each negative has a positive sibling.
import { workspaceEvents } from './generate/fixtures/workspace/operations.js'
import type { WorkspaceEvents } from './generate/fixtures/workspace/types.js'
import type { AnyEventOf, EventOf, EventTable } from './index.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

export function customCreated(event: EventOf<WorkspaceEvents, 'projects__c.created'>) {
  const name: string = event.after.name
  const budget: number | null = event.after.budget
  // @ts-expect-error a field the object does not declare
  event.after.deadline
  return [name, budget]
}

export function extended(event: EventOf<WorkspaceEvents, 'contact.updated'>) {
  const tier: Equals<typeof event.after.tier__c, string | null> = true
  const read: string | null = event.after.tier__c
  // @ts-expect-error an enum field is `string | null` in an event, as in the record (990.26)
  const narrow: 'bronze' | 'gold' | null = event.after.tier__c
  const source: string | null = event.after.referral_source__c
  const prior: string | null | undefined = event.before?.tier__c
  // @ts-expect-error a __c field nobody declared
  event.after.nope__c
  return [tier, read, narrow, source, prior]
}

export function customDeleted(event: EventOf<WorkspaceEvents, 'session_recordings__c.deleted'>) {
  const gone: Equals<typeof event.after, null> = true
  const title: string | undefined = event.before?.title
  // @ts-expect-error a deleted event has no `after`
  event.after?.title
  return [gone, title]
}

export function customNarrows(event: AnyEventOf<WorkspaceEvents>) {
  if (event.type === 'session_recordings__c.updated') {
    const seconds: number | null = event.after.length_seconds
    // @ts-expect-error another object's field
    event.after.budget
    return seconds
  }
  return null
}

export const table: EventTable<WorkspaceEvents> = workspaceEvents
